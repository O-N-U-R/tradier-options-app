"""
Tradier Options for Windows / macOS - standalone app (same screens as the Android app).
Each user enters their OWN Tradier token/account in SETUP; nothing is built in.
Settings and the trade ledger are stored in
  Windows: %APPDATA%\\TradierOptionsApp\\prefs.json
  macOS:   ~/Library/Application Support/TradierOptionsApp/prefs.json
"""
import json
import os
import shutil
import sys
import threading

import requests
import webview

APP_NAME = "Tradier Options"
BASE = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
PAGE = os.path.join(BASE, "web", "win.html")
if sys.platform == "darwin":
    DATA_DIR = os.path.join(os.path.expanduser("~"), "Library", "Application Support", "TradierOptionsApp")
else:
    DATA_DIR = os.path.join(os.environ.get("APPDATA") or os.path.expanduser("~"), "TradierOptionsApp")
PREFS = os.path.join(DATA_DIR, "prefs.json")
ALLOWED = ("https://api.tradier.com/", "https://sandbox.tradier.com/")   # the app may only talk to Tradier


class Api:
    """Called from the page as window.pywebview.api.<method>(...)."""

    def __init__(self):
        self._lock = threading.Lock()
        self._seq = {}
        self._window = None
        os.makedirs(DATA_DIR, exist_ok=True)
        self._prefs = {}
        if os.path.exists(PREFS):
            try:
                with open(PREFS, "r", encoding="utf-8") as f:
                    self._prefs = json.load(f)
                shutil.copyfile(PREFS, PREFS + ".bak")          # one-step backup of settings + ledger
            except Exception:
                if os.path.exists(PREFS + ".bak"):
                    with open(PREFS + ".bak", "r", encoding="utf-8") as f:
                        self._prefs = json.load(f)

    def getAll(self):
        with self._lock:
            return dict(self._prefs)

    def setPref(self, key, value, seq=0):
        with self._lock:
            if seq < self._seq.get(key, -1):      # an older write arrived late - ignore it
                return False
            self._seq[key] = seq
            self._prefs[key] = value
            tmp = PREFS + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self._prefs, f)
            os.replace(tmp, PREFS)
            return True

    def http(self, method, url, body, token):
        if not str(url).startswith(ALLOWED):
            return {"status": 0, "body": "blocked host"}
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        if body:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        try:
            r = requests.request(method, url, data=body or None, headers=headers, timeout=(6, 8))
            return {"status": r.status_code, "body": r.text}
        except Exception as e:
            return {"status": 0, "body": f"network: {type(e).__name__}"}

    def exit(self):
        if self._window:
            self._window.destroy()


def main():
    api = Api()
    win = webview.create_window(APP_NAME, PAGE, js_api=api, width=480, height=960, min_size=(400, 640),
                                background_color="#0B0D12", text_select=True)
    api._window = win
    webview.start()


if __name__ == "__main__":
    main()
