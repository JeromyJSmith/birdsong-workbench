# Birdsong Workbench: static viewer

A static, in-browser viewer for acoustic measurements: spectrogram, pitch (F0) tone nodes, a 3D feature map and a
small exploratory maths lab. It measures sound with classical signal processing and shows numbers; it does not
interpret them, identify species or translate anything.

The page opens a **precomputed demo of a real bird**: a field recording of a robin singing (Bærum, Norway, 3 April
2021) by **Ryan Hodnett**, with its measured spectrogram and pitch. The species is the recordist's label, not something
this software identified. See *Credits* below.

## What this static site can and cannot do

* It can read and display a precomputed analysis JSON, play the bundled WAV (after a click or tap, as browsers
  require) and export the JSON.
* It **cannot analyze new audio**. There is no server, no upload and nothing leaves your browser. Analysing your own
  files needs the local Python version of the app, which is not part of this site.

## Serving locally

The page uses ES modules, which browsers block on `file://`. Serve the folder over HTTP:

```sh
python3 -m http.server 8000
# open http://127.0.0.1:8000/
```

All asset URLs are relative, so it also works under a project sub-path such as `/REPO/`.

## Credits and licence

* **Demo recording:** "Robin (Erithacus rubecula) song - Bærum, Norway 2021-04-03 (02)" by Ryan Hodnett, from
  [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Robin_(Erithacus_rubecula)_song_-_B%C3%A6rum,_Norway_2021-04-03_(02).mp3),
  licensed [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
* **Changes:** converted from MP3 to mono 16-bit 44.1 kHz WAV (`demo/audio.wav`); no trimming, filtering or gain
  change. This adaptation is shared under the same CC BY-SA 4.0 licence.
* **Analysis:** `demo/analysis.json` holds measurements (spectrogram, pitch, events) computed from that recording.
  Measurements are indicative, not scientific validation.
* The page's code is separate from the recording; no other third-party recordings, video or artwork are included.
