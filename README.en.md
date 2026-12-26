<p align="center"><img src="resources/icon/icon.svg" width="88" alt=""></p>

<h1 align="center">Flying draws</h1>

<p align="center">
  <b>Hard to put into words? Draw it.</b><br>
  Circle what to change. An agent edits the code and puts the result back on the canvas for your next round.
</p>

<p align="center"><a href="README.md">简体中文</a> · English</p>

<p align="center">
  <a href="https://github.com/jian-in/Flying-draws/releases/latest"><b>Download for Windows</b></a> ·
  <a href="https://github.com/jian-in/Flying-draws/releases/download/v1.0.1/flying-draws-film.mp4">Watch the film</a> ·
  <a href="#run-from-source">Run from source</a> ·
  <a href="#connect-an-external-agent">Connect Claude Code, Codex or Cursor</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D20.19-339933.svg" alt="Node.js"></a>
</p>

<p align="center">
  <a href="https://github.com/jian-in/Flying-draws/releases/download/v1.0.1/flying-draws-film.mp4"><img src="docs/assets/film-teaser.en.webp" width="100%" alt="Clips from the film: a paper plane drawn on the canvas takes off; a gray button is circled, the page flips over and the code is fixed; several agents draw a soda shop together; thousands of paper planes line up to spell “Draw it. It flies.”"></a><br>
  <sub>Clips from the film. Click for the full version (70 seconds, with sound, captions in Chinese). It's an animation, not a screen recording.</sub>
</p>

**This one is a real result.** One small page, five issues ticked, two rounds of edits by the built-in agent. Contrast went from 2.1 to 5.4 on the button text and from 1.9 to 6.2 on the small print (the accessibility standard asks for at least 4.5), both measured again on the machine after the edit. Including one round of suggestions, it took less than a minute and a half and cost about ¥0.26 (roughly 4 US cents) with `deepseek-flash` at peak pricing.

![The same mistake-notebook page. Before: washed-out buttons and small print, two columns of unequal width. After: readable text, one primary button per card, two equal columns. The lower row magnifies the same card](docs/assets/code-mode-before-after.en.png)

Flying draws is a local desktop canvas built on Electron and Excalidraw. Its handwriting fonts ship with the app, so you can draw offline. There are two ways to use it:

- **With the built-in agent**: click **内置 Agent** (Built-in Agent) in the title bar, and the bundled Fuxi kernel edits your project directly. Screenshots, notes, every version of the result and the change records stay on the canvas, so you don't have to explain the background again in round two or three.
- **As a canvas for other agents**: connect Claude Code, Codex, Cursor, Antigravity and other clients over MCP. The agent can read the boxes, lines and circles you draw. It can also draw its own idea as a proposal first and wait for you to confirm.

![Flying draws: on the canvas, a proposal drawn by the agent is waiting for confirmation; on the right, the built-in agent panel](docs/assets/hero.png)

Only Windows x64 is supported for now. macOS and Linux are untested. The interface is in Chinese, so button names below are given in Chinese with an English gloss.

## Study mode and code mode

Switch between them in the title bar. Each board remembers its own mode, and study mode is the default. Study mode covers explaining problems, marking handwriting, problem sets, self-tests and review. Code mode covers looking around a project, capturing pages, finding flaws and circling UI changes. One round of code mode goes like this:

1. Switch to **编程** (Code) and choose a project folder. Entry points, pages, components and styles are laid out as a project map, with lines showing what uses what. Everything else is in the file tree on the left; click a file to put it on the canvas. This step runs on your machine and calls no model.
2. Click **启动** (Start) to run the project's own dev command (`dev`, `start` and the like in `package.json`). The page window opens once the server is up. If you already have it running, enter the URL instead. Static pages with no dev command can be opened directly.
3. In the page window, go to the screen you want to change and click **拍到画布** (Capture to canvas). For long pages use **拍整页** (Capture full page). You can also switch to tablet or phone width before capturing.
4. The captured page is measured on your machine first: colors that are hard to read, text that is too small, buttons that are hard to hit, cut-off text, elements that stretch the page, images that didn't load, and inputs that don't say what to type. The most serious come first. They are listed on the left and pinned to the screenshot with the same numbers, each with its current value and what it should be. No model is called.
5. Tick the ones you agree with and click **照打勾的改** (Fix what's ticked). Anything unticked is left alone. Click **不用再提** (Don't mention again) on anything you don't want to hear about, and this board won't bring it up again.
6. To change something else, circle it on the screenshot and write a note beside it. The canvas labels which element you circled and which file and line it comes from, for example the “新建任务” (New task) button · App.jsx:18. Send it to the built-in agent or an external one. Your circles and ticked issues arrive with the element and source location attached, so the agent doesn't have to guess from the picture.
7. When the built-in agent has edited the files, the canvas captures the page again at the same URL and size and places it on the right. Each ticked issue is measured again and marked “对比度 1.6 → 4.7” (contrast 1.6 → 4.7) or “还在” (still there), and the spots you circled get a dashed box. If you used an external agent or edited the code yourself, click **重拍对照** (Capture again and compare).
8. Visual hierarchy, alignment, spacing and wording can't be measured. For those, click **让代理补几条** (Ask the agent for more). It looks at the screenshot and suggests a few, pinned to the picture in the same way for you to tick. This calls a model, and it has to be one that can read images.

![Code mode: numbered pins on the screenshot, the measured issues and suggested fixes listed on the left, and a label showing that the circled button is on line 18 of App.jsx](docs/assets/code-mode.png)

The before-and-after picture at the top was made this way. Of the five ticked issues, three were measured on the machine (hard-to-read buttons and small print, and a delete button that was too small) and two were suggested by the agent from the screenshot (three buttons with no clear primary, and two columns of unequal width). The built-in agent ran on `deepseek-flash`, with one round of suggestions and two rounds of edits.

Contrast follows the WCAG formula, using the actual pixels in the screenshot as the background. Text over images or gradients is not judged when the background can't be pinned down. Disabled controls, code blocks, ellipses and deliberately collapsed text don't count as issues either. It would rather say too little than be wrong.

Source locations come from the framework's development mode. On a production build, only tags and text can be recognized. This has been verified with React 19 + Vite, which gives the file and line; the line may be off by one or two. Vue, Svelte and Astro rely on the markers their own dev modes leave behind and haven't been tried on a real project yet.

Project folders and URLs are stored on your machine in `~/.flyingdraws/projects.json`, not in the board file.

## Changing a page with the built-in agent, round by round

1. Drag a screenshot of the page onto the canvas, circle what should change and write a note beside it, such as “make the health bar 1.5× bigger and the number bold”.
2. Select all of that, type your goal in the panel on the right and press `Ctrl+Enter`. The agent receives the screenshot and the pixel coordinates of your circle on the original image. (These are converted correctly even if the image was scaled, cropped or flipped on the canvas.)
3. The agent finds the code in the project folder you chose, changes it, then opens the page and takes a new screenshot. Unsent drafts stay where they were when you switch boards or tasks, and are cleared when the window closes. Each new board uses its own folder by default. If several boards belong to one project, click the folder name next to the input box and choose the same folder for each.
4. The new screenshot is placed to the right of the original, with a dashed box where you circled, so you can compare the two side by side.
5. When you've checked it, click **改对了** (Looks right) or **没改对** (Not right). If it isn't right you can add a reason, and the next round takes it along.
6. **本轮改动** (Changes this round) in the panel lists the files changed in this round. Click one to see the diff. Uncommitted changes that were there before the round are not included; files the agent changed by running commands are. If a tool reports a write but the snapshot shows no difference, the panel lists the file names the tool reported and the folder being compared.

Results line up as `v1 → v2 → v3`, and each connecting line names the files changed in that round.

![Rounds of changes: circled notes on a page screenshot, with the new screenshot after each round lined up in a row](docs/assets/visual-evolution.png)

Some details for everyday use:

- **Approvals**: by default you are asked according to risk. Read-only commands, and the preview server started in the current round (including shutting it down), go through without a prompt. Other approval cards offer **本任务内都允许** (Allow for this task), after which calls with exactly the same arguments go straight through in that task. One click in the panel clears the list. The YOLO switch in the panel turns off confirmation for every tool call. It lasts only until the app is closed; after a restart you are asked again.
- **Plan first**: **先拟计划** is off by default, so the agent starts as soon as you send. Tick it and the agent writes a plan first, then acts once you confirm.
- **Runs in the background**: closing the window only hides it to the tray, and tasks keep running. The tray tells you when something needs your confirmation.
- **Turn an image into an editable diagram**: select an image, such as a whiteboard photo or an architecture screenshot, and click **转成可编辑图** (Make editable). The agent rebuilds it as boxes and lines you can drag and retype.
- **Explain a problem**: select a picture of a problem, or a problem card that holds one, and click **讲这道题** (Explain this). The agent writes the solution step by step inside the card, below the picture: one transformation per step, each with its reason. When it's done it ticks the title and adds one to three topic tags such as “#等价无穷小” (equivalent infinitesimals). Tags are part of the card title, so you edit them by editing the title. If the picture isn't in a card yet, one is wrapped around it in place. Anything you've typed in the input box is sent along as an extra request. Needs a model that can read images.
- **Ask about a step**: while a problem is being explained, select one or more formulas on the canvas and click **追问这一步** (Ask about this step). The agent writes the missing steps beside them, each with its reason, and nothing lands on the canvas until you confirm. Anything you've typed in the input box is sent along as your question.
- **Mark my work**: write your solution by hand in a card, select the handwriting and click **批改这几步** (Mark these steps). The agent reads each line as LaTeX and gives its own verdict. The canvas then checks constant equalities, chains of equalities and neighboring steps numerically, and changes the verdict to wrong if the two sides turn out not to be equal. A line that can be checked in full and agrees is marked “✓ 抽样相符” (matches at sampled points). If the result differs between positive and negative values, it says “需看取值条件” (depends on the domain). Steps after the first mistake that are themselves correct are marked “承上步” (follows from the previous step), and unreadable ones get a “?”. The canvas draws all the marks in one column to the right of your handwriting, and the agent writes the correct working below the first mistake. Marks and corrections avoid whatever is already there, and your handwriting is never moved or changed. If the handwriting is in a card, the screenshot includes that card and the problem picture; otherwise it covers the selected strokes and any image underneath. Needs a model that can read images.
- **Problem sets and explaining in a row**: **题册** (Problem set) in the “⋯” menu lists the problem cards on the current board on the left, with the same F numbers the agent sees. Explained ones are ticked. (A card counts as explained once it holds explanation formulas written by the agent; marking symbols don't count.) Click a row and the canvas moves to that card and selects it. **接着讲没讲过的 N 道** (Explain the remaining N) sends the problems one by one in the same task, starting from the selected card, or from the first unexplained one if nothing is selected. If the agent only answers in text and writes nothing into the card, the run stops and that problem stays unexplained. The run also stops, and says why, when the model returns an error (including a 429 from Antigravity), when you press stop or switch boards, when the card is deleted, or when the model can't read images. Needs a model that can read images.
- **Self-test**: in the problem set, choose an explained problem and click **遮住解答自测** (Hide the solution and test myself). The approach, derivation and conclusion the agent wrote in that card are covered, leaving only dashed boxes. Write a step in the card yourself, then compare by clicking **揭开第 N 步** (Reveal step N) on a dashed box or **揭开下一步** (Reveal the next step) at the bottom. The order is the same as the agent's reading order. There are also buttons for **全部揭开** (Reveal all) and **重新遮住** (Cover again). The problem picture and your handwriting are never covered, and you can still select your work and have it marked. Covering only affects what you see: the board file, the screenshots and what the agent reads are complete. Switching boards or clicking **结束** (End) brings everything back. No model is called.
- **Review**: once everything has been revealed, four buttons appear at the bottom: **不会 / 模糊 / 会了 / 很熟** (Again / Hard / Good / Easy). Click one and the canvas schedules the next review with the FSRS spaced repetition algorithm (“不会” comes back in 10 minutes). The record is stored in the card and travels with the board. At the top of the problem set you can filter by **今日复习** (Due today), **错题** (Mistakes: marked wrong, or rated “不会” by you) and topic tag. **开始今日复习** (Start today's review) picks only problems that are due right now and moves on to the next one as you rate. Problems due later today are listed as well, and you can test yourself on them early. No model is called.
- **Hints**: stuck in a self-test? Click **给点提示** (Give me a hint) at the bottom, and the agent writes a hint to the right of the card without giving away the answer. Each step has up to three levels, each more specific than the last: first the direction, then the formula or theorem to use, then the first small move. Revealing the next step starts again from level one. Hints send only the text and formulas in the card, not a screenshot. This calls a model.
- **Mock exam**: enter the number of problems in the problem set and click **开始模考** (Start mock exam). Problems are drawn at random, with equal probability, from the explained ones in the current filter and shown in F-number order, with every explanation covered and a timer running. Move between them with **上一题 / 下一题** (Previous / Next). When you hand in, all explanations are revealed and the report shows the total time and the time per problem. Rate each problem and it sums up how well you know each topic, weakest first. The ratings also count toward your review schedule. Starting the next self-test or review puts the last report away and keeps the ratings you gave. No model is called.
- **Function plots**: with `add_plot` the agent gives only an expression and a range, and the canvas samples it locally and draws an accurate plot. It chooses the y range, breaks the curve at asymptotes and draws them as dashed lines, and can mark a few points. Up to four curves.
- **Derivations are checked automatically**: in a derivation chain written by the agent, neighboring steps joined by “=” are compared at several sets of random values. A step that doesn't match is still drawn, with a red “（验算存疑）” (check failed) after it, and the agent is told which step it was and at which values the two sides differ, so it can delete those steps and write them again. It can check limits, derivatives and partial derivatives, definite integrals (including improper and iterated ones), indefinite integrals (both sides are differentiated first, so any constant of integration will do), finite sums and infinite series, and binomial coefficients; determinants, matrix arithmetic and elementary row operations (compared by reduced row echelon form); and, once `f(x)=…` or `A=…` has been written, later uses such as `f'(1)` and `|A|`. When a step in the middle can't be understood, the later result is compared with an earlier step. Steps that are ambiguous, can't be computed reliably or rest on extra premises (a substitution, a given condition) are not checked, and neither is an equation on a line of its own, which may be one to solve. It would rather miss a mistake than accuse a correct step.
- **Import problems from a PDF**: drag a PDF onto the canvas, or click **导入 PDF…** (Import PDF…) in the “⋯” menu. Choose pages and draw boxes around the problems (several at a time, across pages if needed). White backgrounds are removed by default, and one click puts everything on the canvas. **自动识别例题** (Detect examples) boxes every problem that starts with 【例 N】 (Example N), trims the blank answer space below it and joins problems that run across pages. With **每题一张卡片** (One card per problem) ticked, each problem goes into its own card titled “例 N”, four to a row. Scanned PDFs have no text layer, so you are asked to draw the boxes by hand. Encrypted PDFs ask for the password, and the encoding tables missing from older Chinese PDFs ship with the app. If you switch boards while cropping, the crops stay in the window; click **放回** (Put back) to return to the original board and insert them. When the agent reads the canvas, it can see which page each problem came from. All rendering happens on your machine, with no network access.
- **Dark mode**: formulas are inverted on a dark canvas in the same way as handwriting. Formulas on older boards are converted when you open them, without changing the board's content.
- **Models**: three protocols are supported: OpenAI-compatible APIs, Anthropic Messages and Gemini. **模型设置** (Model settings) starts with the `deepseek-flash` preset from DeepSeek (tested, and it can read images), so you only need to enter a key. Choose **自定义** (Custom) to enter another base URL and model name. If the model accepts images, remember to tick **该模型支持图片输入** (This model accepts images). Otherwise only the canvas structure is sent, without screenshots.
- **OCR (optional)**: the built-in agent normally looks at images directly, so nothing else is needed. If you want it to read text in images with an OCR program, or to read scanned PDFs, install [Tesseract](https://github.com/UB-Mannheim/tesseract/wiki) separately and tick the Chinese language pack (`chi_sim`) during setup. It is found automatically in the default location or on the system PATH. If it's somewhere else, point the `TESSERACT_EXE` environment variable at `tesseract.exe`.

## For external agents: the MCP canvas

Once connected, an agent that calls `canvas_read` gets a description instead of a pile of coordinates. Take the sample board in this repository, [`examples/architecture-sketch.excalidraw`](examples/architecture-sketch.excalidraw). This is what the agent reads (the actual output is in Chinese; it's translated here):

```text
Board "arch" v1: 5 nodes, 4 connections, 3 texts, 1 freehand stroke
Nodes:
  N1 "API gateway" rectangle
  N2 "JWT auth" diamond
  N3 "Core order service" rectangle
  N4 "PostgreSQL primary" rectangle
  N5 "Redis session store" ellipse
Connections:
  N1 "API gateway" → N2 "JWT auth", labeled "HTTPS"
  N2 "JWT auth" → N3 "Core order service", labeled "signature verified"
  N2 "JWT auth" ↔ N5 "Redis session store", labeled "revocation list lookup"
  N3 "Core order service" → N4 "PostgreSQL primary", labeled "commit transaction"
Texts:
  T1 "Rate limit: 200 req/s per IP" (below N1 "API gateway")
  T2 "Add silent dual-token renewal here!" (above N2 "JWT auth")
  T3 "Check the idempotency key before charging" (below N3 "Core order service")
Freehand:
  S1 a circle around N2 "JWT auth", to the right of N1 "API gateway"
```

Content that text can't convey, such as handwriting, comes with a screenshot. When only one card or region is read, the screenshot covers just that part and other cards aren't sent along.

When an agent wants to change the canvas, it can first use `canvas_propose` to draw the change as a half-transparent dashed proposal, with a red box around anything it wants to delete. You can move things, edit the text or remove a change you don't want right there on the canvas, and then confirm. Whatever you adjusted by hand is written up as text and sent back to the agent.

![Rebuilding from a picture, and a proposal: a whiteboard photo on the left, the editable diagram rebuilt from it and a proposal waiting for confirmation on the right](docs/assets/trace-and-propose.png)

For explaining math, `canvas_draw` and `canvas_propose` have dedicated operations:

- `add_math` typesets a single formula with KaTeX.
- `add_derivation` lays out a chain of steps. Each step makes one transformation, and from the second step on each must give a reason, shown in small gray text. Equals signs on continued lines are aligned automatically. Neighboring “=” steps are checked numerically; a mismatch is flagged in red and explained in the result.
- `add_frame` creates a problem card. Pass `frame` to put content inside it. The title can carry progress, such as “例 12 ✓”.

A formula image that came out wrong can be removed with `delete_image`, by its I number or element ID. New content in a card is stacked from top to bottom by default. For a small flowchart inside a card, pass `direction: "right"` to lay it out in a row, with enough room between connected nodes for the arrows to be visible.

When there are many formulas, `canvas_read` expands only the recently changed cards by default and folds the rest into one line each. Use the `frame` or `region` parameter to expand them (`frame` takes an F number, a card title, or `id:<element ID>` to look up by element ID only). In the structured format (`format: "graph"`), formulas come as clean `latex`, with the reason in a separate `why` field. The Antigravity backend tends to return 429 when the context holds many formulas, so reading is more frugal when Antigravity is used over ACP: by default it gets only the card index and formula counts, at most three of the selected formulas are expanded, and whole cards are read one at a time when needed.

Several agents can draw on the same board at once, each in its own color. The bar at the bottom of the canvas filters by author, and `canvas_pass` hands the pen to another agent together with a note. Click **发给 agent** (Send to agent, `Ctrl+Shift+Enter`) to send what you've drawn to the agent you choose. If that agent isn't waiting, an instruction to fetch the drawing is placed on your clipboard, ready to paste to it.

![Several agents filling in different branches of a workflow on the same board](docs/assets/workflow-collab.png)

### The 10 canvas tools

The read and write tools all take `board` to choose a board and `as` to state the agent's seat name. If the board isn't the one in front of you, the agent reads and writes in the background without switching your view. Only `canvas_open` switches boards, and it waits until you finish the stroke you're drawing. When another board needs you to confirm or draw something while you're using the canvas, you only get a notice at the top; click **过去看看** (Go and look) to go there. It switches by itself only when you aren't at the canvas.

| Tool | What it does |
|---|---|
| `canvas_open` | Opens the canvas window or switches to a given board; creates the board if it doesn't exist |
| `canvas_list` | Lists all boards with version numbers and element counts |
| `canvas_rename` | Renames a board or changes its display title |
| `canvas_delete` | Deletes a board; the file goes to the system recycle bin (at least one board is always kept) |
| `canvas_read` | Reads the board description, with an optional structured format and screenshot; can read just one problem card or region; also picks up drawings the user sent and pens handed over by others |
| `canvas_request` | Shows a banner at the top of the canvas asking the user to draw something |
| `canvas_wait` | Waits for the user's response, a drawing the user sends, or a pen handed over by another seat (up to 45 seconds per call) |
| `canvas_pass` | Hands the board and a note to another seat |
| `canvas_propose` | Draws a proposal to be confirmed; once the user confirms, `canvas_wait` returns the result and a description of any manual edits |
| `canvas_draw` | Adds, changes or deletes nodes, connections, text, formulas, derivations and problem cards directly, or rebuilds an image as an editable diagram |

## Install and run

### Download the desktop app (Windows x64)

Download `Flying-draws-win32-x64.zip` from [Releases](https://github.com/jian-in/Flying-draws/releases/latest), unzip it anywhere and run `Flying draws.exe`. Electron and the Fuxi kernel are included, so you don't need Node.js.

- The exe isn't code-signed. The first time you run it, Windows may say “Windows protected your PC”. Click “More info”, then “Run anyway”.
- The built-in agent uses git to record the changes in each round. Without git, changes can only be roughly counted from the tool records.
- Connecting an external agent still requires Node.js on your machine. See [Connect an external agent](#connect-an-external-agent).

### Run from source

You need:

- Windows x64 (the built-in agent's kernel is only prebuilt for this platform; the MCP canvas alone doesn't have this limit, but other platforms are untested)
- Node.js 20.19 or later
- git (to record the changes in each round; without it, changes can only be roughly counted from the tool records)

```bash
npm install
npm run build
npm start
```

`npm install` also downloads the Fuxi kernel from this repository's Releases and verifies its SHA-256. If that was skipped because you were offline, run `npm run fetch:fuxi` once you're back online. If Electron downloads slowly from mainland China, set a mirror before installing:

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install
```

To build a folder that runs on its own, use `npm run package:desktop`. The result is in `dist/Flying-draws-win32-x64/`. If you don't need the built-in agent, `npm run package:canvas` builds a package with just the canvas.

### Connect an external agent

The MCP bridge is a Node script and needs Node.js 20.19 or later on your machine. Run the setup guide. It prints the command for each client, with the paths already filled in:

```bash
# From source: build first, then run this in the repository root
node out/bridge/index.js setup

# With the downloaded app: the bridge is in the unzipped folder and finds Flying draws.exe in the same package
node "<unzipped folder>\resources\app\out\bridge\index.js" setup
```

The commands below use the source folder. With the desktop app, replace `out/bridge/index.js` with the path inside the unzipped folder.

To see just one client (`claude`, `cursor`, `codex` or `antigravity`):

```bash
node out/bridge/index.js setup claude
```

For Claude Code, the command looks like this:

```bash
claude mcp add --scope user flying-draws -- node "/your/path/out/bridge/index.js"
```

You don't have to open the canvas first. The window comes up by itself the first time the agent calls `canvas_open` or `canvas_read`. If it won't connect, run `node out/bridge/index.js doctor`, which checks the Node version, the build output, the location of the desktop app, the local service and the kernel.

Some clients have sessions that can't use MCP, such as a chat embedded in another app, but can run terminal commands. In that case, call the canvas tools directly with `call`. The arguments are one JSON object, which you can also put in a file and pass as `@filename`. Use `--as` to set the seat:

```bash
node out/bridge/index.js call canvas_wait '{"board":"default","timeout_s":40}' --as backend
node out/bridge/index.js call canvas_draw @ops.json --as backend
node out/bridge/index.js call --list
```

These are the same tools as in MCP mode. Results are printed to the terminal, and screenshots are saved as temporary files with their paths printed. If `FLYINGDRAWS_HOME` is set, it first tells you which data folder it is using, so you don't connect to another canvas by accident.

To try the sample board, copy `examples/architecture-sketch.excalidraw` to `~/.flyingdraws/boards/arch.excalidraw` and tell your agent: “Use canvas_read to see what I circled on the arch board, then use canvas_propose to add the dual-token refresh flow.”

## Where your data is stored and where it goes

Everything is stored on your machine under `~/.flyingdraws/`. Set the `FLYINGDRAWS_HOME` environment variable to use another location.

| What | Where |
|---|---|
| Boards | `boards/*.excalidraw` |
| Model settings and keys | `agent/config.toml` (a key can also be written as `env:VARIABLE_NAME`, so it isn't stored in plain text) |
| Task records and result screenshots | `agent/` |
| Snapshots of each round's changes | `agent/baselines/` |

If saving fails, for example because a sync client or antivirus is holding the file, the title bar shows “没存上，正在重试” (Not saved, retrying), and the save goes through once the file is released. Deleted boards are in the system recycle bin and can be restored.

If a board can't be loaded at startup, the app keeps the original file and saves new content to a separate “恢复草稿” (Recovered draft) board. When you delete the current board, it first tries to read another one. If none can be opened, the current board is kept.

Change snapshots are stored in this folder, and nothing is written to your project: its index, commits and `.git` directory are left untouched. Diffs are kept for the last 50 rounds of each project. Older rounds keep only the list of files, and old snapshots are cleaned up automatically. If the working folder isn't a git repository, folders such as `node_modules` and `dist` are left out, and folders with more than 20,000 files or 1 GB in total aren't snapshotted.

The canvas and external agents talk through a local service. It listens only on `127.0.0.1`, requires a random token and refuses requests from browsers.

There is only one case in which data leaves your machine: when you start a task in the built-in agent, or an external agent reads the canvas, the board description and screenshots are sent to the model provider you configured. Commands and file edits run on your machine.

Besides the text, formulas and element positions on the canvas, the board description says where images came from: the file name and page number for problems from a PDF, and the page address for web screenshots. The note you write when you click **发给 agent**, and the messages agents leave when they hand over, are also passed to an agent when it reads the canvas.

PDFs are rendered only on your machine, and the original file is never sent. Problem pictures cropped onto the canvas are part of the board, so they go to the model with the screenshot when an agent reads the canvas or explains the problem. **批改这几步** captures only the part being marked: the card, if the handwriting is in one (handwriting you didn't select is left out), or otherwise the selected strokes and any image underneath. That screenshot contains your handwriting.

## Development

| Command | What it does |
|---|---|
| `npm run dev` | Development mode with hot reload |
| `npm run build` | Builds the app into `out/` and compiles the MCP bridge |
| `npm start` | Runs the built app |
| `npm run typecheck` | Type checking |
| `npm test` | Unit tests |
| `npm run test:fast` | Quick unit tests (skips the slow baseline and CLI tests) |
| `npm run e2e:draw` | End-to-end tests for boards, drawing and proposals in an isolated instance |
| `npm run e2e:regressions` | Checks recovery of damaged files, importing across boards, problem set progress, review and file change notices, using isolated boards and a mock ACP |
| `npm run e2e:agent` | End-to-end tests for the built-in agent against a fake local model service; no real model is called |
| `npm run e2e:code` | Runs through code mode with a small React project and a mock ACP: project map, dev server, page capture, measuring, circles to source, fixing what's ticked, capturing again |
| `npm run inspect -- <file>` | Prints the structure of an `.excalidraw` file |
| `npm run fetch:fuxi` | Downloads and verifies the prebuilt Fuxi kernel |

```text
src/bridge/     MCP bridge and command line (setup, doctor, call)
src/main/       main process: boards, local service, canvas semantics, proposal diffs, built-in agent, change snapshots, window docking
src/preload/    the interface exposed to the page
src/renderer/   canvas UI and the built-in agent panel
src/shared/     types shared by the main process and the page
test/           unit tests
scripts/        kernel download, packaging, end-to-end tests and other scripts
```

How proposals are compared with your manual edits, how concurrent writes avoid conflicts, how circles on a screenshot are converted back to pixels on the original image, and how the window docks beside an IDE are all described in [docs/architecture.md](docs/architecture.md). The protocol between the bundled kernel and its host is in [docs/fuxi-host-plan.md](docs/fuxi-host-plan.md). Both documents are in Chinese.

## License

This project is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the licenses of bundled dependencies and fonts.

The canvas component is based on [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT). Flying draws is an independent project and is not affiliated with Excalidraw.
