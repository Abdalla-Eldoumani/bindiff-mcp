# Changelog

## 1.1.0

- `compare_binaries` compares the code of every function, so a change that keeps the size shows up. It gives the first instruction that differs
- Changed strings and floating point constants show up as the old and the new one
- `hexdump_section` prints the bytes. It used to drop nearly every row
- Stripped programs list their dynamic symbols instead of none
- ARM64 files work without a second copy of the server, once `binutils-aarch64-linux-gnu` is installed
- `diff_sections` lists sections with the same size and different bytes
- `BINDIFF_FILES_DIR` keeps the server inside one folder
- A file whose name starts with `@` is read as a file. `nm` used to take it as a list of options, which could load code
- Patterns for `list_functions` get a second to finish, and replies are cut at 100,000 characters
- `size` from binutils is no longer needed

## 1.0.0

First version.
