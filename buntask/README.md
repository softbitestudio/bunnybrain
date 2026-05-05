# BunTask 🐰

> A BunTask is a Done Task!

A whimsical task manager / desktop screensaver. Every task you add spawns a bunny with its foot in a snare. Complete the task — the bunny breaks free, dances, and roams a sunny meadow munching strawberries. 💕

## How to use

1. **Download** `index.html`
2. **Double-click** it — opens in any modern browser (Chrome, Firefox, Safari, Edge)
3. **Add 2 or more tasks** using the panel in the top-left
4. **Click "Done!"** on a task to free its bunny

That's it. No internet connection required. No install. No build step.

## Screensaver mode

- Press **F** (or click **Hide UI**) to hide the task panel — just the meadow remains
- Use your browser's **fullscreen** (F11 / Ctrl+Cmd+F) for a true screensaver feel
- The bunnies wander, munch strawberries, and keep the scene lively on their own

### Windows screensaver tip

Chrome and Edge support a `--kiosk` flag for borderless fullscreen:

```
chrome.exe --kiosk "C:\path\to\index.html"
```

Pair with a screensaver launcher (e.g. ScreenSaverPro) that runs a browser command.

## Data

Tasks are saved in your browser's `localStorage` — they persist across page reloads and survive closing the tab. Clearing browser data will reset them.
