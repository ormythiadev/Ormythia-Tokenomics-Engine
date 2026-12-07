# Ormythia art pipeline

Turns AI-generated images into the game's layered, animated Ormythians. You make images; the tools do the rest.

## 1. Generate — automatic (xAI API, the Grok Imagine model)

One-time: create an API key at console.x.ai (add a few dollars of credit) and store it privately:

```bash
mkdir -p ~/.config/ormythia && (umask 077; read -rsp "xAI API key: " K && echo "$K" > ~/.config/ormythia/xai-key; echo)
```

```bash
npm run art:generate -- --only body --variants 3   # 5 bodies, 3 candidates each (~$0.60)
```

Look at `art/raw/body-*.jpg` and `art/candidates/`; move your favorite of each into `art/raw/` (same name). Then:

```bash
npm run art:generate        # every other piece, drawn in the style of your bodies (~$11 total)
```

Already-generated pieces are skipped; `--force` redoes, `--only wings` / `--only wings-ember-3` limits, `--dry-run` shows the cost first.

## 1b. Generate — by hand (any image AI)

Open **`PROMPTS.md`**: 140 numbered pieces, each with a ready-to-paste prompt and its file name.

- Start with the **5 bodies**. Pick your favorite and use it plus the glade painting as the **style reference** for everything else, so the whole roster looks like one game.
- Square (1:1), highest quality. Re-roll anything with a busy background or a pose that doesn't match the prompt (bodies facing right, wing/horn roots at the bottom-right, tail base on the right).
- Bodies stay **grey** — the game colors each Ormythian randomly. Beaks, claws and eyes may keep their own color.
- Save each image as `art/raw/<file name>.png` (jpg/webp also fine), e.g. `art/raw/wings-ember-3.png`.

`npm run art:prompts` re-writes PROMPTS.md with a ✔ next to every piece already in `art/raw/`.

## 2. Process (one command)

```bash
npm run art:process
```

For every new or changed image: removes the background (offline AI cutout), trims, sizes and saves it to
`public/art/c/`, makes the body color masks, and guesses each part's attachment point. Glow art (runes,
auras) on black is converted to transparency. `--force` redoes everything, `--only <file name>` one piece.

## 3. Fit (rig editor)

```bash
npm run dev     # then open http://localhost:5173/?rig
```

For each body and slot: **drag** where that trait attaches (once per body — it applies to all 25 designs of
the slot), set **Size** and **Angle**, place the **far wing / far horn**. Use **Set part pivot** to click the
exact root point of a design if the automatic guess is off, and **Check all 25** to see every design of the
slot on that body. **Save rig** writes `src/art/rig.json`.

## 4. Play

An Ormythian is drawn with the illustrations as soon as its body and all of its traits have art; until then
it uses the placeholder art. Commit `public/art/c/`, `src/art/manifest.json` and `src/art/rig.json`
(raw images in `art/raw/` stay out of git — keep a backup of them).
