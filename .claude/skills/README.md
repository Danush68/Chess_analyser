# Design skills

Claude reads these when it works on the website. None of this is published: only `docs/` is.

| Folder | Source | Licence | Copied from commit |
|---|---|---|---|
| `frontend-design` | [anthropics/skills](https://github.com/anthropics/skills) | Apache 2.0 | 719bc4d |
| `ui-ux-pro-max` | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) | MIT | 57b7b61 |
| `taste-skill` | [leonxlnx/taste-skill](https://github.com/leonxlnx/taste-skill) | MIT | 033b4aa |
| `impeccable` | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | Apache 2.0 | a4c4862 |
| `unslop` | [heydamir/unslop](https://github.com/heydamir/unslop) by Damir Sokolovsky | CC BY 4.0 | 86c7e48 |

Changes from the originals:

- `taste-skill`: renamed from `design-taste-frontend`, without the hook that ran its checker script at the end of
  every turn, and without the folders inside `assets/` (photos, objects, effects, over 100 MB), so features that use them will not work.
- `ui-ux-pro-max`: without its test files.
- `impeccable`: its optional automatic hooks are not switched on. Its `impeccable` command downloads a program from the
  author's GitHub releases the first time it runs.
