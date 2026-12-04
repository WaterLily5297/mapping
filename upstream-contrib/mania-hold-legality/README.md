# Upstream contribution: mania hold legality

A change proposed for [OliBomby/Mapperatorinator](https://github.com/OliBomby/Mapperatorinator).
It has not been submitted there. `PR_DRAFT.md` is the description to use when it is.

It adds an opt-in inference flag, `mania_hold_legality` (default `false`). When it is on,
decoding never places a mania note or a hold-note start in a column that is still held.
Details, limits and test results are in `PR_DRAFT.md`.

## Files

- `0001-Add-opt-in-mania-hold-legality-constraint-during-dec.patch`: one commit
  (`git format-patch`) against upstream `d31a634710945d74eb8efb72d54c0ea85a6d60c2`,
  including `tests/test_mania_hold_legality.py`.
- `PR_DRAFT.md`: the upstream pull request text.

## Apply and test

```bash
git clone https://github.com/OliBomby/Mapperatorinator.git && cd Mapperatorinator
git checkout d31a634710945d74eb8efb72d54c0ea85a6d60c2
git am /path/to/mapping/upstream-contrib/mania-hold-legality/0001-*.patch
python -m unittest tests/test_mania_hold_legality.py -v
python inference.py ... gamemode=3 mania_hold_legality=true   # use it
```

CI (`.github/workflows/upstream-contrib.yml`) applies the patch to the pinned upstream
and runs those tests on every change in this folder.

## To submit upstream

From a fork of Mapperatorinator: push the applied commit to a branch, then open a pull
request to `OliBomby/Mapperatorinator:main` with `PR_DRAFT.md` as the body. Discussing
it first on the project's Discord is a good idea, since there is no CONTRIBUTING guide.
