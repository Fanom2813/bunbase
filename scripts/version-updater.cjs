// The version is in src/types.ts too, as the single binary has no package.json to read. commit-and-tag-version uses this (.versionrc.json).
const at = /(BUNBASE_VERSION = ')([^']+)/
module.exports = {
  readVersion: (text) => at.exec(text)[2],
  writeVersion: (text, version) => text.replace(at, (_, before) => before + version),
}
