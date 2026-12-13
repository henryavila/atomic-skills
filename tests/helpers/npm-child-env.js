// The environment of an npm child that must not read the user's npm settings.
//
// `npm test` hands every setting of the user's npmrc to its children as an
// `npm_config_*` variable (`npm_config_allow_scripts`, `npm_config_userconfig`
// pointing at the real ~/.npmrc, ...). A test that installs into a throwaway
// HOME must drop them, or an `allow-scripts` line in the user's npmrc makes
// npm 11 refuse the project install with EALLOWSCRIPTS.
export function withoutNpmConfig(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.toLowerCase().startsWith('npm_config_')),
  );
}
