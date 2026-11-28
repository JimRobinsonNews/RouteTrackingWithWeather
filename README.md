# Meteomatics Route Planner (BETA)
Developed by JRobinson.

![promo image](/public/brag.jpg)

Route weather planner built on the Meteomatics **trajectory** endpoint (`POST https://wx.meteomatics.com/trajectory-3d/...`) with the US1k model (`mm-us1k`).

## Run
```bash
cp .env.example .env     # add MM_USER / MM_PASS (never commit .env)
npm start                # http://localhost:5173  (Node 18+, zero dependencies)
npm run demo             # synthetic data, no credentials needed
```
Without credentials the app runs in clearly-labelled **DEMO DATA** mode (synthetic weather) so the UI can be shown offline.

## How it works
1. `/api/plan` routes with OSRM (up to 2 distinct routes; synthesizes an alternative via an offset waypoint if OSRM returns one).
2. Each route is sampled every ~6–10 mi; each sample gets an ETA from the route duration and the chosen departure (now / +12 / +24 / +48 h).
3. One trajectory POST per route returns temp, wind, gust, dir, precip, snow, freezing rain, T-storm prob, visibility.
4. NWS alerts are fetched per ~25 mi along the route (`/alerts/active?point=`) and flagged active/not-active at the ETA.
5. Triggers are evaluated in the browser, so editing a threshold re-scores and re-ranks routes instantly.

## Known gaps / next steps
- Routing: public OSRM (car profile). Swap for Valhalla/Here truck profile (height, weight, hazmat).
- Basemap: OSM raster darkened by CSS. For production use a keyed dark vector style (Stadia/MapTiler) – CARTO tiles now need a key.
- Clouds layer is GOES IR (NASA GIBS), radar is NEXRAD (Iowa Mesonet): both observed. Swap in Meteomatics WMS forecast layers.
- Parameter names (`prob_tstorm_1h:p`, `freezing_rain_1h:idx`, ...) should be verified against your account; edit `PARAMS` in server.js.
- Mobile/CarPlay/Android Auto: UI is responsive; native app would reuse `/api/plan`.

## Repo layout
- `server.js` — static server + API proxy (routing, trajectory, NWS, WMS tiles)
- `public/` — web app (Leaflet, vanilla JS)
- `brag-output/` — 45 s launch video source (Hyperframes composition, plan, brief, share copy). The rendered `brag.mp4` is not committed; re-render with `cd brag-output/composition && npx hyperframes render --output ../brag.mp4`.
- Deep links for demos/screenshots: `/?ex=0&h=24&vt=6&trig=1&scroll=%23steps`

---

## Contact Jim for upgraded weather

This project uses Meteomatics weather data. If you want upgraded, commercial-grade weather for your own product or operations, reach out to Jim directly: [Jim Robinson on the Meteomatics experts page](https://www.meteomatics.com/en/experts/jim-robinson/?utm_source=github&utm_medium=readme&utm_campaign=routetrackingwithweather&utm_content=contact-jim). On that page, click **Expert Call** to get in touch.
