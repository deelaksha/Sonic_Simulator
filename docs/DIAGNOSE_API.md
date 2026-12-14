# Diagnosis API: why does my lab fail?

Give the API a topology lab. It tells you what fails, why, how to fix it, and
whether the cause is **your configuration** or **the simulator**.

## From the app

1. Open the lab and press **Diagnose** in the top bar. The result is shown there.
2. Press **Share and make a link**. The lab is saved in the cloud, shared, and you get:

   `https://<your-site>/api/diagnose/session_…`

3. Paste that link into ChatGPT, Claude or a chat, or press **Copy report** and
   paste the text.
4. If the simulator may be at fault, the button **Copy prompt to fix the
   simulator** appears. Paste that into Claude Code in this repository.

Anyone with the link can read the report and open a copy of the lab. **Share**,
**Make it private** ends that. Passwords, keys and SNMP communities are
removed from the report, but not from the saved lab itself.

## From a script

Shared lab, by session ID (press **Share** in the top bar to share the lab and copy the ID):

```bash
curl https://<your-site>/api/diagnose/session_1794929513378_v3ypy
curl https://<your-site>/api/diagnose/session_1794929513378_v3ypy?format=json
```

A lab that is not saved in the cloud: **File › Export to a file**, then

```bash
curl -X POST --data-binary @lab.json https://<your-site>/api/diagnose
```

## What you get

Markdown by default, JSON with `?format=json`:

| Field | Meaning |
|---|---|
| `verdict` | `no-problem-found`, `configuration`, `simulator`, `configuration-and-simulator` or `unclear` |
| `summary` | The answer in one or two sentences |
| `findings[]` | `title`, `why`, `fix`, `device`, `severity`, `evidence`, and `blame` (`configuration`, `simulator`, `unclear`) |
| `pings[]` | Which host reached which, checked by the simulator |
| `topology`, `configurations`, `state` | Cables, running configuration and tables of every device |
| `recentCommands[]` | What was typed, and the output |
| `fixPrompt` | Prompt for fixing the simulator, or `null` |

| Status | Meaning |
|---|---|
| 400 | Not a session ID, or not a lab file |
| 403 | The lab is private. Share it first, or use `POST` |
| 404 | No lab saved under this ID. Press **Save** first |
| 413 | The lab is larger than 4 MB |
| 502 | The database could not be reached. Use `POST` instead |

## Limits

- It diagnoses topology labs, not the single-switch Hardware lab (`/lab`).
- The lab is checked as it was when it was saved. Press **Save** again after a change.
- The checker can be wrong. `unclear` means it found a failure but no certain cause.
