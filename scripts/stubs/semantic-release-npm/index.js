function unsupported(hook) {
  throw new Error(
    `@semantic-release/npm.${hook} is disabled by the local override in package.json; ` +
      "this repository publishes through its dedicated release-train pipeline instead of @semantic-release/npm."
  );
}

export function verifyConditions() {
  unsupported("verifyConditions");
}

export function prepare() {
  unsupported("prepare");
}

export function publish() {
  unsupported("publish");
}

export function addChannel() {
  unsupported("addChannel");
}
