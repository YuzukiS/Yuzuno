#!/bin/sh
# A dsh that never answers, not even --version (YN-263): for a catalog read
# that runs out of time or is cancelled. It ends with its process group.
exec sleep 30
