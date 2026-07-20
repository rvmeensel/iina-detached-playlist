# detached playlist

an IINA plugin that puts the playlist in its own window, separate from the video.

IINA shows the playlist as a sidebar inside the player window, or as a strip in
the mini player. if you run a second display, or you just want the list beside
the video instead of on top of it, there isnt a built in option for that. this
adds one.

![the playlist tab](docs/playlist.png)

![the chapters tab](docs/chapters.png)

## what it does

the window has the same two tabs the built in sidebar has, Playlist and
Chapters.

the playlist tab gives you the file list with a duration on every row, the
current item highlighted and scrolled into view, click to jump, drag to
reorder, and a right click menu with play, play next, remove, remove others and
show in finder. theres a filter box, and the toolbar has prev, play/pause,
next, shuffle, loop playlist and add files. the currently playing row also gets
a live progress bar, and rows you have watched before show where you left off.

chapters shows each chapter with its start and end time and jumps on click,
same as the native tab.

keyboard: arrows move the selection, enter plays, delete removes, space is
play/pause, slash focuses the filter.

## about the durations

this was the annoying part. IINA does compute a duration for every playlist
row, but it keeps them in a private in memory cache that plugins cant read, and
it drops the whole thing when the app quits. so the plugin works them out on its
own, in three steps:

1- if the file shows up in IINAs playback history, take the duration and the
resume position from there.

2- otherwise look it up in a local cache.

3- otherwise probe it in the background with mdls, which ships with macOS. if
mdls comes back empty, which happens with mkv because spotlight doesnt index
duration for those, it falls back to ffprobe when you have it installed.

results are cached for good, so a file gets probed once and never again. the
cache is keyed by a hash of the path instead of the path itself, so the
preferences file doesnt end up holding a readable list of everything you played.

network entries dont get a duration, theres nothing to probe.

## permissions

it asks for file-system. thats because IINA gates iina.utils.exec behind that
permission and exec is what runs mdls and ffprobe. the plugin never reads file
contents and makes no network requests. deny it and everything still works, you
just lose durations for files you have never played.

## install

grab the .iinaplgz from releases and open it with IINA, then enable the plugin
in Settings > Plugins. new plugins start disabled.

for hacking on it, clone the repo and run

```console
./install-dev.sh
```

which symlinks the folder into IINAs plugins directory as a dev plugin, so
edits are picked up without repackaging. restart IINA after installing.

open the window from Plugin > Detached Playlist Window or with option command P.
theres also a toggle in the plugin settings to open it automatically when a file
starts.

## what it cant do

the thing i actually wanted and could not get is making IINAs own playlist
button in the control bar open this window instead of the sidebar. the toolbar
is a compiled Int enum, theres no plugin API to add or replace a button there,
and no event that reports the sidebar opening, so you cant even react after the
fact. the clean fix would be a plugin API for contributing a toolbar button,
which i want to propose upstream at some point.

## license

MIT
