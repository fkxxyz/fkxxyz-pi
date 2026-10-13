# Search limit test workspace

This isolated workspace loads only `extensions/tool-policy/limit-search.ts`; its `.pi/disable-preset` marker disables the global default preset.

Start Pi here and ask it to run these bash commands:

```bash
command -v rg find fd grep
rg 'search-limit' sample.txt
grep 'search-limit' sample.txt
find . -name sample.txt
fd sample
rg --unsafe 'search-limit' sample.txt
```

Command lookup should resolve all four names to `extensions/tool-policy/search-bin/`. Normal searches should return the sample; each search executable must be installed on the host. The automated `tests/limit-search.test.ts` exercises timeouts with controlled slow executables, without scanning a large filesystem.
