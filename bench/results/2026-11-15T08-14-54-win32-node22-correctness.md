| mode | runs | updates | lost (worst run) | duplicated | corrupt lines | writer errors (retried) | reader: torn views / reads | reader: file shrank | wall ms (median) |
|---|---|---|---|---|---|---|---|---|---|
| append | 3 | 1000 | 0 | 0 | 0 | 0 | 0 / 38350 | 0 | 65 |
| rmw | 3 | 1000 | 996 | 0 | 0 | 0 | 5 / 41250 | 2361 | 1641 |
| rmw-rename | 3 | 1000 | 23 | 0 | 0 | 2679 | 0 / 52800 | 185 | 15568 |
| rmw-lock | 3 | 1000 | 0 | 0 | 0 | 0 | 243 / 39900 | 523 | 11005 |
