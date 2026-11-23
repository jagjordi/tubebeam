# TubeBeam for Chrome

The browser-side twin of the TubeBeam phone app: right-click a YouTube video, or press the
toolbar button on a watch page, and it plays in **SmartTube** on your Android TV. Same
mechanism as the app, an ADB `am start` with a `youtube.com` VIEW intent, which also wakes the
TV and launches SmartTube.

```
chrome/
  manifest.json        Manifest V3 (the "key" pins the extension ID so the helper can trust it)
  background.js        context menus, keyboard shortcut, notifications
  popup.html/js        the "share sheet": one TV sends at once, several TVs show a picker
  options.html/js      helper status, TV list, Add TV + trust flow, settings, TV setup help
  youtube.js           link parser + player-app preference (port of YouTubeLinkParser/TargetApp)
  store.js             TVs and settings in chrome.storage.sync
  bridge.js            native-messaging client
  sender.js            send + retry-without-package + find-the-TV-again-by-serial
  host/
    tubebeam_host.py   native messaging helper: drives the adb binary (stdlib only)
    install.sh         registers the helper with Chrome / Chromium / Brave / Edge / Vivaldi
    uninstall.sh
    test_host.py
  youtube.test.js
```

## Why a helper

Chrome extensions cannot open TCP sockets, so the extension sends small JSON requests to a
Python script through Chrome's [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
and the script runs `adb`. The helper only accepts canonical `youtube.com/watch` URLs and only
runs the handful of commands the app runs: `connect`, `get-state`, `pm list packages`,
`getprop`, `input keyevent KEYCODE_WAKEUP` and `am start`. The TV trusts the computer's own
ADB key (`~/.android/adbkey`); the options page shows its fingerprint so you can compare it
with the TV's prompt.

## Install

1. Have `adb` (Android platform-tools) and `python3` on the computer.
2. Register the helper (safe to re-run; it writes one small JSON file per browser it finds):
   ```sh
   bash host/install.sh
   ```
3. `chrome://extensions` → *Developer mode* → *Load unpacked* → pick this `chrome/` folder.
   The options page opens: it should say "Helper OK". Add a TV (name + IP), press
   **Connect**, accept the *Allow USB debugging?* prompt on the TV, then *Send a test video*.

TV-side setup (Developer options, network debugging on port 5555) is the same as for the app
and is listed on the options page.

## Use

| Where | What |
|---|---|
| Toolbar button on a watch / shorts / live page | sends at once to the only TV or the default; otherwise a picker with reachability dots and *Remember my choice* |
| Toolbar button elsewhere | paste a link |
| Right-click a video link (feed, sidebar, search, any site) or a watch page | **Send to TV**, **Queue on TV** (a submenu per TV when there are several) |
| `Alt+Shift+Y` | send the current tab's video to the TV TubeBeam would pick on its own |

**Queue on TV** sends the `add_to_queue` extra; it needs the SmartTube patch in `../smarttube/`,
stock SmartTube just plays the video. If a TV's stored IP stops answering, the helper sweeps
the local /24 for port 5555 and matches the TV by serial (read on first contact), then
retries and saves the new address, the same self-healing the app does.

## Test

```sh
npm test            # node --test youtube.test.js && python3 host/test_host.py
python3 host/tubebeam_host.py --selftest
```

`popup.html?url=https://youtu.be/dQw4w9WgXcQ&nosend` opens the popup as a tab with a fixed video and no auto-send,
handy for poking at it.

## Limitations

- Classic ADB over TCP (port 5555) only; Android 11+ *Wireless debugging* pairing is not implemented.
- Each browser profile keeps its own TV list (`chrome.storage.sync`); the helper registration is per browser.
- The helper runs whatever `adb` it finds (`TUBEBEAM_ADB`, `PATH`, common SDK folders), sharing the adb server
  and key with the rest of the machine.
