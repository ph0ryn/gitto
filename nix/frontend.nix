{ pkgs, version }:

let
  pname = "gitto-frontend";

  src = pkgs.lib.fileset.toSource {
    root = ../frontend;
    fileset = pkgs.lib.fileset.unions [
      ../frontend/index.html
      ../frontend/.gitignore
      ../frontend/package.json
      ../frontend/pnpm-lock.yaml
      ../frontend/src
      ../frontend/tsconfig.json
      ../frontend/vite.config.test.ts
      ../frontend/vite.config.ts
    ];
  };

  depsSrc = pkgs.lib.fileset.toSource {
    root = ../frontend;
    fileset = pkgs.lib.fileset.unions [
      ../frontend/package.json
      ../frontend/pnpm-lock.yaml
    ];
  };

  # pnpm 12 in nixpkgs must not follow the `packageManager` field pinned to
  # pnpm 11 in package.json, and vp resolves the package manager itself.
  pnpmEnv = {
    CI = "true";
    npm_config_manage_package_manager_versions = "false";
    VP_PACKAGE_MANAGER = "pnpm@${pkgs.pnpm.version}";
  };

  # Fetched once from the registry; every offline pnpm derivation below
  # replays this store. Only package.json / pnpm-lock.yaml changes trigger a
  # re-fetch, so editing frontend sources reuses the cached derivation.
  pnpmDeps = pkgs.fetchPnpmDeps {
    inherit pname;
    src = depsSrc;
    fetcherVersion = 4;
    hash = "sha256-5zJC+zrFaYRqVhuBWhiDfnyL2JWnJfDMD1amew8XyR0=";
    env = pnpmEnv;
  };
in
pkgs.stdenvNoCC.mkDerivation {
  inherit
    pname
    version
    src
    pnpmDeps
    ;

  nativeBuildInputs = [
    pkgs.nodejs_24
    pkgs.pnpm
    pkgs.pnpmConfigHook
  ];

  env = pnpmEnv;

  buildPhase = ''
    runHook preBuild
    pnpm run build
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out"
    cp -r dist "$out/"
    runHook postInstall
  '';

  passthru = {
    inherit src pnpmDeps pnpmEnv;
  };
}
