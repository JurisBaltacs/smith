# Sandbox image for smith. It only provides Node and git: the harness code and
# the workspace are mounted in at run time by sandbox.sh, and nothing is copied
# into the image. SMITH_SANDBOX tells src/index.js it is allowed to start.
FROM node:22
ENV SMITH_SANDBOX=1 HOME=/home/sandbox
WORKDIR /work
