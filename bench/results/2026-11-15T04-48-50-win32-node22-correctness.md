| mode | runs | updates | lost (worst run) | duplicated | corrupt lines | writer errors (retried) | reader: torn views / reads | reader: file shrank | wall ms (median) |
|---|---|---|---|---|---|---|---|---|---|
| append | 3 | 1000 | 0 | 0 | 0 | 0 | 0 / 25650 | 0 | 108 |
| rmw | 3 | 1000 | 991 | 0 | 0 | 0 | 11 / 35300 | 2285 | 2133 |
| rmw-rename | 3 | 1000 | 42 | 0 | 0 | 3088 | 0 / 39498 | 0 | 19645 |
| rmw-lock | 3 | 1000 | 0 | 0 | 0 | 0 | 245 / 32350 | 520 | 13794 |
