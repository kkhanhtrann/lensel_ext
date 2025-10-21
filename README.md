# Lensel

Lensel is a browser extension that keeps context while you read, surfaces a floating assistant when you highlight text, and answers follow-up questions without leaving the page.

## Features

- **Contextual AI Assistant**: Highlight text and ask questions without leaving your page
- **Math Rendering**: Displays LaTeX math expressions (inline `$...$` and display `$$...$$`)
- **Syntax Highlighting**: Code blocks with language-specific highlighting via Shiki
- **Persistent Conversations**: Follow-up questions maintain context from previous messages
- **Light/Dark Themes**: Automatic theme detection or manual toggle

## Directory Layout

- `manifest.json` – Chrome MV3 manifest
- `config/systemPrompt.txt` – System instructions for the AI assistant
- `src/background.js` – Service worker, OpenAI bridge, Chrome messaging
- `src/content.js` – Inline assistant UI, highlight detection, Markdown renderer
- `src/content.css` – Styles injected into the page overlay
- `src/mathRenderer.js` – Pure HTML/CSS LaTeX math renderer (no external dependencies)
- `src/popup.html / css / js` – Toolbar popup (API key + model control center)
- `assets/` – Icons and vendor libraries (Shiki for syntax highlighting)

## Math Rendering

Lensel includes a custom, zero-dependency math renderer that converts LaTeX notation to styled HTML:

**Supported LaTeX:**
- Greek letters: `\alpha`, `\beta`, `\gamma`, etc.
- Subscripts/superscripts: `X_t`, `x^2`, `X_{abc}`
- Operators: `\times`, `\sum`, `\prod`, `\int`, `\partial`, `\nabla`
- Comparison: `\leq`, `\geq`, `\approx`, `\equiv`
- Sets: `\in`, `\subset`, `\cup`, `\cap`, `\emptyset`
- Logic: `\forall`, `\exists`, `\land`, `\lor`
- Arrows: `\to`, `\rightarrow`, `\implies`, `\iff`
- Fractions: `\frac{a}{b}`
- Text: `\text{}`, `\mathbf{}`, `\mathbb{}`

**Why a custom renderer?**
- No external dependencies (KaTeX/MathJax)
- Works on pages with strict Content Security Policy (CSP)
- No Chrome extension permission issues
- Renders in any DOM context (bullets, paragraphs, tables)

## Install Locally

1. Visit `chrome://extensions` in Chrome
2. Enable **Developer mode** in the top-right corner
3. Click **Load unpacked** and choose the repository root (`Lensel/`)
4. Pin the Lensel icon for quick access

## Configure Lensel

1. Open the toolbar popup
2. Paste your OpenAI API key (sk-...)
3. Choose your preferred GPT model
4. Click **Save changes** – your key is stored locally via `chrome.storage.local`

## Using the Overlay

1. **Highlight text** – A floating composer appears beside your selection
2. **Ask questions** – Type and press Enter to send
3. **Get answers** – Responses render with Markdown, code highlighting, and math
4. **Follow up** – Continue the conversation; context is preserved
5. **Clear** – Click "Remove" to start fresh with new text

## Quick Keys

- **Enter**: Send the prompt (Shift+Enter for newline)
- **Esc**: Close the bubble/panel
- **Remove**: Clear the saved highlight

## Technical Notes

### Math Rendering Implementation
Located in `src/mathRenderer.js`, the renderer:
1. Uses regex to find `$...$` (inline) and `$$...$$` (display) math
2. Converts LaTeX commands to Unicode symbols (∑, α, π, etc.)
3. Converts subscripts/superscripts to HTML tags (`<sub>`, `<sup>`)
4. Wraps output in styled `<span>` elements

### Syntax Highlighting
Uses Shiki with dynamic imports for code highlighting. Supports 100+ languages with the GitHub theme.

## Credits

Built by [Kaiden Tran](https://www.linkedin.com/in/kaiden-tran/)

## License

MIT
