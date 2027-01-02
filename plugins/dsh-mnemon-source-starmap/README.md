# dsh-mnemon-source-starmap

An optional, read-only memory star map for Mnemon Memory Spaces. It is an independent DSH bundle and is not part of the Starter's default composition. Install this package separately; its own bundle entry is disabled by default until you enable **Mnemon Star Map** in the plugin manager.

The page is available under **Memory System -> Star map** and stays beside the native Memory Spaces overview, recall and content pages. It reads the same Memory Spaces graph and runtime entries; it does not create, edit, delete or move memories.

## Views and controls

- **Deep space** shows memory stars clustered around a glowing particle planet with procedural nebula dust.
- **Spiral galaxy** projects stars along spiral arms over an attributed M101 image and period detail.
- **Neural web** brings related memories closer and gives memory connections more weight.
- **Central object** switches between the particle **Planet**, a blue-violet **Black hole** and a white-gold **Lensed black hole**. Both black holes use a real-time WebGL 2 accretion disk and bent-light ring around a dark shadow; drag vertically to change the viewing angle and zoom in to inspect the disk. Without WebGL 2, a simpler orbiting particle disk is used.
- **Galaxy rotation** slowly turns the direction and opacity of stars around the centre independently of orbital camera motion. Set a period from 2 to 30 minutes per turn (default 6 minutes).
- **Meteors** are occasional decorative streaks with adjustable minimum/maximum gaps (1-120 seconds) and 1-12 meteors per group. They are not recall events.
- **Memory connection** controls show all edges, focused edges or none. Focus flight, drag-to-orbit, wheel zoom, keyboard navigation, immersion, automatic tours and the setting panel remain available.
- **Reduce motion** pauses orbital motion, galaxy rotation, meteor animation and the black-hole flow. Hidden tabs, dragging and reading a selected memory also pause motion; wheel zoom does not pause a running rotation.

Display preferences are stored in the local browser storage under `mnemon.source-starmap.v1`. The activity projection in the Host reads only committed Mnemon read/write receipts to highlight recalled and newly created memories. It stores no query text, excerpts or memory content and is excluded from summaries and model context.

## Privacy and local rendering

The renderer is bundled and runs locally. It makes no network requests, has no telemetry and uses no CDN, remote fonts or external textures. The galaxy image is embedded in the client bundle. The plugin does not read files outside its own bundle except through the DSH and Mnemon APIs already used by the page.

All memory content stays in the existing Mnemon spaces and DSH session events. The plugin has no credentials, analytics, private keys or external services. Removing or disabling the plugin stops its page and projection; existing memory data is unaffected.

## Development

From the repository root, install dependencies with `pnpm install`, then run
`pnpm --filter dsh-mnemon-source-starmap typecheck`, `... test`, and `... build`.

`tsdown` compiles the Host entry into `lib/index.js` and its declarations; `build.mjs` bundles the browser modules and the required Three.js modules into `lib/client.js` and embeds `assets/m101-disk.webp`. The build is offline after dependencies are installed. `lib/` is generated and is not committed.

## Assets and licenses

- The plugin code is MIT licensed; see [LICENSE](./LICENSE).
- Three.js r180 is MIT licensed. Its license notice is retained in the generated browser bundle; only the modules needed by the particle renderer are included.
- The spiral-galaxy plate is derived from [M101, ESA/Hubble heic0602a](https://esahubble.org/images/heic0602a/), image credit European Space Agency and NASA. The source is used under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and the [ESA/Hubble terms](https://esahubble.org/copyright/). The embedded plate was cropped, color-graded and separated into layers by the star-map renderer. The attribution is also shown in the spiral view.
- Procedural black-hole optics, nebula dust and meteors are generated in the browser and use no third-party images.
