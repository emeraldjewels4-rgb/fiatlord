# Hub reconstruction inputs

Recovery-only inputs for the 30 November hub shell, kept separate from the
dashboard sources in `build/web`.

- `index.html` is the patched production shell from the recovery archive
  (`fiatlord-recovery/2026-12-02-upstream-networks-404/proposed/index.html`).
- `assets/index-47a9e2aa9f75.js` is the archived production bundle.
- `assets/index-6o21nwvo.css`, `ads.html` and `ads.js` are copied from
  `build/web` because the production shell references them.

Stage it with:

```text
python build/make_site_fiatlord.py --hub
python build/make_site_fiatlord.py --hub --check
```

That writes `build/site-fiatlord-hub` and uses
`build/site-fiatlord.hub.deploy.json`. It does not replace `build/site-fiatlord`
or the dashboard manifest.

Exact recovery of worker `19ca0fd6378c` remains preferred. This tree exists so
the clear-failure shell patch can be tested and shipped if the exact worker
module or source cannot be recovered. Nothing here was deployed.
