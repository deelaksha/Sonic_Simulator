"use client";
/**
 * Browser side of a session: one WebSocket per tab, automatic reconnect with
 * backoff, ordered + de-duplicated event delivery (by seq), and replay of
 * missed events on reconnect (or a full resync when the server ring no longer
 * reaches back far enough).
 */
import type { ClientMsg, FullState, ServerMsg, SessionEvent } from "./protocol";

export type ConnStatus = "connecting" | "open" | "reconnecting" | "gone";

export interface ConnHandlers {
  welcome(state: FullState): void;
  event(ev: SessionEvent): void;
  status(s: ConnStatus, detail?: string): void;
  error(message: string): void;
}

export class SessionConnection {
  private ws?: WebSocket;
  private lastSeq = -1;
  private attempt = 0;
  private closed = false;
  private queue: ClientMsg[] = [];
  private retryTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;

  constructor(
    private sessionId: string,
    private h: ConnHandlers,
  ) {
    this.open();
  }

  private url() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    return `${proto}://${location.host}/ws?session=${this.sessionId}${this.lastSeq >= 0 ? `&lastSeq=${this.lastSeq}` : ""}`;
  }

  private open() {
    if (this.closed) return;
    this.h.status(this.attempt ? "reconnecting" : "connecting");
    const ws = new WebSocket(this.url());
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.h.status("open");
      for (const m of this.queue.splice(0)) ws.send(JSON.stringify(m));
      this.pingTimer = setInterval(() => this.send({ type: "ping" }), 15_000);
    };
    ws.onmessage = (e) => this.onMessage(JSON.parse(String(e.data)) as ServerMsg);
    ws.onclose = () => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.closed) return;
      this.attempt++;
      const delay = Math.min(10_000, 400 * 2 ** Math.min(this.attempt, 5));
      this.h.status("reconnecting", `retrying in ${Math.round(delay / 1000)} s`);
      this.retryTimer = setTimeout(() => this.open(), delay);
    };
  }

  private accept(ev: SessionEvent) {
    if (ev.seq <= this.lastSeq) return; // duplicate (e.g. replay overlap)
    if (this.lastSeq >= 0 && ev.seq !== this.lastSeq + 1) {
      // gap: drop the socket; the reconnect replays from lastSeq (or resyncs)
      this.ws?.close();
      return;
    }
    this.lastSeq = ev.seq;
    this.h.event(ev);
  }

  private onMessage(m: ServerMsg) {
    switch (m.type) {
      case "welcome":
        this.lastSeq = m.state.seq;
        return this.h.welcome(m.state);
      case "replay":
        for (const ev of m.events) this.accept(ev);
        return;
      case "event":
        return this.accept(m.event);
      case "error":
        return this.h.error(m.message);
      case "gone":
        this.closed = true;
        this.ws?.close();
        return this.h.status("gone", m.reason);
      case "pong":
        return;
    }
  }

  send(m: ClientMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
    else if (m.type !== "ping" && this.queue.length < 100) this.queue.push(m);
  }

  /** Test hook / user action: drop the socket and let the reconnect logic take over. */
  dropConnection() {
    this.ws?.close();
  }

  close() {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close();
  }
}
