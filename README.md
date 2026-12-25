# bindiff-mcp

bindiff-mcp tells an AI assistant what changed between two builds of a program. It names the functions whose code is different and shows the first instruction that changed. It works on ELF files, which covers Linux programs and most kernels and firmware. It isn't related to Google's BinDiff.

![The desktop of AEOS before and after a fix. On the left the background is bright cyan and the icons are purple. On the right it's dark, with icons in their own colours.](docs/aeos-colours.png)

[AEOS](https://github.com/Abdalla-Eldoumani/aeos) is a kernel I wrote, and its desktop used to come up looking like the one on the left. I gave the server the build from before the fix and the build from after it, and asked what changed.

```
### Functions whose code changed: 2

| Function                  | Instructions | First difference, old | New           |
| ------------------------- | ------------ | --------------------- | ------------- |
| desktop_draw_background   | 44 -> 50     | mov w20, #0x492d      | mov w20, #0x0 |
| virtio_gpu_update_display | 158          | mov w2, #0x4          | mov w2, #0x2  |
```

`virtio_gpu_update_display` tells the graphics card what order the colours of a pixel come in, and order 4 became order 2. That function has 158 instructions in both builds, so a tool that only compares sizes says it's the same. The other one draws the background, and its maths went wrong when a colour gets darker from top to bottom. With only the pixel order fixed, the desktop comes up orange. The other 575 functions didn't change.

Every address in a program moves when something before it grows, so two builds of the same source can differ almost everywhere. The server compares what an instruction points at. A call or a variable goes by its name, and a string by its text, so if you only reword a message you see the old text next to the new one.

## Set it up

You need Node 20 or newer, and GNU binutils (`sudo apt install binutils`, or see [docs/installation.md](docs/installation.md)). To disassemble ARM64 programs on another kind of computer, install `binutils-aarch64-linux-gnu` as well.

```bash
git clone https://github.com/Abdalla-Eldoumani/bindiff-mcp.git
cd bindiff-mcp
npm install
npm run build
```

Then add it to your MCP client. Most of them take a block like this.

```json
{
  "mcpServers": {
    "bindiff": {
      "command": "node",
      "args": ["/absolute/path/to/bindiff-mcp/dist/index.js"]
    }
  }
}
```

Now you can ask what changed between two files. It also answers questions about one file, like which functions are the biggest, what it imports, or what the assembly of a function looks like. [docs/examples.md](docs/examples.md) has more to ask, and [docs/tools.md](docs/tools.md) goes through the ten tools.

## Check it

`npm test` builds a [small C program](tests/fixtures/shop.c) with gcc, for x86-64 and for ARM64. Then it changes `<=` to `<` in one function and `10` to `5` in another, builds it again, and expects the server to come back with exactly those two names. It does the same with a function added in the middle, where only the caller should show up, and with code that moved but didn't change, where nothing should. The other tools are checked against `nm`, `readelf` and the bytes in the file. It needs `gcc` and `gcc-aarch64-linux-gnu`, and takes under a minute.

## What it can touch on your machine

It runs `nm`, `objdump` and `readelf` on the files you name, and it doesn't write anything or use the network. It never runs the program it's looking at.

Out of the box it opens any program you can open yourself. Set `BINDIFF_FILES_DIR` to a folder and it stays in there.

Names inside a program are whatever its author typed, and your assistant gets to read them. The three tools are also a lot of C reading a file that somebody else made. If you don't trust the program, run the server in a container.

## What it doesn't do yet

- It shows the first difference in each function. For the rest, ask for the disassembly of both.
- It goes by names, so it can't compare stripped programs function by function, and a renamed function shows up as one removed and one added.
- I've only tried the comparison on x86-64 and ARM64.
- Each binutils call stops after 30 seconds or 50 MB of output, which is too little for something the size of a browser.
- No Mach-O or PE files, so no macOS or Windows programs.

MIT licensed.
