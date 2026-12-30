#!/bin/sh
# What a build adds to the version: "+4.a9e1d57" is the 4th commit after the release, at a9e1d57.
# Nothing for the release itself, or where git does not know the last one.
git describe --tags --long --match 'v[0-9]*' 2>/dev/null | sed -nE '/-0-g[0-9a-f]+$/!s/^.*-([0-9]+)-g([0-9a-f]+)$/+\1.\2/p' | tr -d '\n'
