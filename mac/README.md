# Mac app (coming later)

This folder will hold the thin Swift menu bar/notch app. It will only handle what needs native macOS access: voice, the cursor, drawing on screen, a global hotkey and the small status light by the notch. Everything else (the agent, memory, tasks) stays in the TypeScript core, which the Swift app will talk to over the same local API on `127.0.0.1`.

Planned notch behaviour (so it can live alongside other notch apps such as Vorssaint):

1. Another notch app keeps hover.
2. Personal Agent opens with a hotkey (or voice): its panel drops down from the notch while you use it.
3. A tiny status light beside the notch glows while the agent is thinking or running a task; click it to open the panel.
