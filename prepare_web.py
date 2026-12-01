"""Copy the app screens from the Android project and add the Windows bridge (win.html)."""
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "TradierMobile", "app", "src", "main", "assets")
OUT = os.path.join(HERE, "web")

BRIDGE = r"""<script>
/* Windows bridge: gives the app the same window.Native the Android app has. */
(function () {
  let seq = 0, started = false;
  function start() {
    if (started || !window.pywebview || !window.pywebview.api) return; started = true;
    pywebview.api.getAll().then(function (all) {
      const P = all || {};
      window.Native = {
        getPref: (k) => P[k] || "",
        setPref: (k, v) => { P[k] = v; pywebview.api.setPref(k, v, ++seq); },
        getBuildConfig: () => "{}",                 // no credentials are built into the Windows app
        http: (id, m, u, b, t) => pywebview.api.http(m, u, b, t)
          .then((r) => window.__httpCb(id, r.status, r.body))
          .catch((e) => window.__httpCb(id, 0, "bridge: " + e)),
        keepScreenOn: () => {}, vibrate: () => {}, exitApp: () => pywebview.api.exit(),
      };
      const s = document.createElement("script"); s.src = "app.js"; document.body.appendChild(s);
    });
  }
  window.addEventListener("pywebviewready", start);
  setTimeout(start, 300); setTimeout(start, 1500);
  document.addEventListener("keydown", (e) => {           // arrow keys page through days on the PnL tab
    if (document.activeElement && document.activeElement.tagName === "INPUT") return;
    if (e.key === "ArrowLeft" && window.stepDay && document.getElementById("p-fee").classList.contains("on")) window.stepDay(-1);
    if (e.key === "ArrowRight" && window.stepDay && document.getElementById("p-fee").classList.contains("on")) window.stepDay(1);
  });
})();
</script>"""

def main():
    if not os.path.isdir(SRC):
        if os.path.exists(os.path.join(OUT, "win.html")):          # Mac build kit: screens already included
            print("using the included web screens:", OUT)
            return
        sys.exit(f"ERROR: app screens not found at {SRC}")
    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    shutil.copytree(SRC, OUT)
    stale = os.path.join(OUT, "tradier_config.json")      # never ship anyone's credentials
    if os.path.exists(stale):
        os.remove(stale)
    html = open(os.path.join(OUT, "index.html"), encoding="utf-8").read()
    tag = '<script src="app.js"></script>'
    if tag not in html:
        sys.exit("ERROR: index.html layout changed - script tag not found")
    html = html.replace(tag, BRIDGE).replace("<title>Tradier Options</title>", "<title>Tradier Options (Windows)</title>")
    with open(os.path.join(OUT, "win.html"), "w", encoding="utf-8") as f:
        f.write(html)
    print("web screens prepared:", OUT)

if __name__ == "__main__":
    main()
