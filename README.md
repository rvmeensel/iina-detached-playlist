# Detached Playlist

An IINA plugin that puts the playlist in its own window, separate from the video.

IINA shows the playlist as a sidebar inside the player window, or as a strip in
the mini player. If you run a second display, or you simply want the list beside
the video instead of on top of it, there is no built-in option for that. This
adds one.

![The playlist tab](docs/playlist.png)

![The chapters tab](docs/chapters.png)

## What it does

The window has the same two tabs as the built-in sidebar: Playlist and Chapters.

The Playlist tab shows the file list with a duration on every row, the current
item highlighted and scrolled into view, click to jump, drag to reorder, and a
right-click menu with Play, Play Next, Remove, Remove Others and Show in Finder.
There is a filter box, and the toolbar has previous, play/pause, next, shuffle,
loop playlist and add files. The row that is currently playing also gets a live
progress bar, and rows you have watched before show where you left off.

The Chapters tab lists each chapter with its start and end time, and jumps to it
on click, the same as the native tab.

Keyboard: arrow keys move the selection, Enter plays, Delete removes, Space
toggles play/pause, and `/` focuses the filter.

## About the durations

This was the fiddly part. IINA does compute a duration for every playlist row,
but it keeps those values in a private in-memory cache that plugins cannot read,
and it discards the cache when the app quits. So the plugin works them out on its
own, in three steps:

1. If the file appears in IINA's playback history, take the duration and the
   resume position from there.
2. Otherwise, look it up in a local cache.
3. Otherwise, probe it in the background with `mdls`, which ships with macOS. If
   `mdls` returns nothing, which happens with `.mkv` because Spotlight does not
   index duration for those files, it falls back to `ffprobe` when that is
   installed.

Results are cached permanently, so a file is probed once and never again. The
cache is keyed by a hash of the path rather than the path itself, so the
preferences file does not end up holding a readable list of everything you have
played.

Network entries do not get a duration, since there is nothing to probe.

## Permissions

The plugin requests `file-system`. That is because IINA gates
`iina.utils.exec()` behind this permission, and `exec` is what runs `mdls` and
`ffprobe`. The plugin never reads file contents and makes no network requests.
If you deny it, everything still works; you only lose durations for files you
have never played.

## Install

Download the `.iinaplgz` file from
[Releases](https://github.com/HowDidTheCatGetSoFat/iina-detached-playlist/releases)
and open it with IINA, then enable the plugin in **Settings → Plugins**. Newly
installed plugins start disabled.

To work on the plugin, clone the repository and run:

```console
./install-dev.sh
```

This symlinks the folder into IINA's plugins directory as a development plugin,
so your edits are picked up without repackaging. Restart IINA after installing.

Open the window from **Plugin → Detached Playlist Window** or with `⌥⌘P`. There
is also a setting to open it automatically when a file starts playing.

## What it cannot do

The one thing I wanted and could not get is making IINA's own playlist button in
the control bar open this window instead of the sidebar. The toolbar is a
compiled `Int` enum, there is no plugin API for adding or replacing a button
there, and no event reports the sidebar opening, so the plugin cannot even react
after the fact. The clean fix would be a plugin API for contributing a toolbar
button, which I would like to propose upstream.

## License

MIT
