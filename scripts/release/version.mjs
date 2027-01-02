const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:alpha|rc)\.(?:0|[1-9]\d*)))?$/;

const RELEASE_TYPES = new Set(["major", "minor", "patch"]);

export function parseVersion(version) {
  const match = VERSION_PATTERN.exec(version);
  if (!match) {
    throw new Error(
      `version must be x.y.z, x.y.z-alpha.n, or x.y.z-rc.n, got ${version}`,
    );
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

export function isVersion(version) {
  return typeof version === "string" && VERSION_PATTERN.test(version);
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const numbers = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (numbers !== 0) return numbers;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const [leftChannel, leftNumber] = a.prerelease.split(".");
  const [rightChannel, rightNumber] = b.prerelease.split(".");
  if (leftChannel !== rightChannel) {
    return leftChannel === "alpha" ? -1 : 1;
  }
  return Number(leftNumber) - Number(rightNumber);
}

export function nextVersion(current, request) {
  if (!RELEASE_TYPES.has(request)) {
    parseVersion(request);
    return request;
  }
  const { major, minor, patch } = parseVersion(current);
  if (request === "major") return `${major + 1}.0.0`;
  if (request === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function releaseTag(version) {
  parseVersion(version);
  return `regenic-v${version}`;
}

export function isPrerelease(version) {
  return parseVersion(version).prerelease !== null;
}
