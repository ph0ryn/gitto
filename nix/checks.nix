{
  pkgs,
  version,
  frontend,
  gitto,
}:

let
  source = pkgs.lib.fileset.toSource {
    root = ../.;
    fileset = pkgs.lib.fileset.unions (
      [
        ../Cargo.lock
        ../Cargo.toml
        ../LICENSE
        ../THIRD_PARTY_NOTICES.txt
        ../src
      ]
      ++ pkgs.lib.optional (builtins.pathExists ../README.md) ../README.md
    );
  };

  rustClippy = pkgs.rustPlatform.buildRustPackage {
    pname = "gitto-backend-clippy";
    inherit version;
    src = source;
    cargoLock.lockFile = ../Cargo.lock;

    nativeBuildInputs = [
      pkgs.clippy
      pkgs.cmake
      pkgs.pkg-config
    ];

    preBuild = ''
      mkdir -p frontend/dist
      cp -r ${frontend}/dist/. frontend/dist/
    '';

    doCheck = false;
    buildPhase = ''
      runHook preBuild
      cargo clippy --all-targets --all-features -- -D warnings
      runHook postBuild
    '';
    installPhase = ''
      mkdir -p "$out"
      touch "$out/checked"
    '';
  };

  rustFmt =
    pkgs.runCommand "gitto-backend-fmt"
      {
        nativeBuildInputs = [
          pkgs.cargo
          pkgs.rustfmt
        ];
      }
      ''
        cp -r ${source} source
        chmod -R u+w source
        cd source
        cargo fmt --all -- --check
        touch "$out"
      '';

  # Fully offline: dependencies come from frontend.pnpmDeps via pnpmConfigHook.
  pnpmCheck =
    name: script:
    pkgs.stdenvNoCC.mkDerivation {
      pname = "gitto-frontend-${name}";
      inherit version;
      src = frontend.src;
      inherit (frontend) pnpmDeps;
      inherit (frontend) nativeBuildInputs;
      env = frontend.pnpmEnv;
      dontFixup = true;
      buildPhase = ''
        runHook preBuild
        pnpm run ${script}
        ${pkgs.lib.optionalString (script == "build") ''
          diff -r ${frontend}/dist dist
        ''}
        runHook postBuild
      '';
      installPhase = ''
        touch "$out"
      '';
    };
in
{
  backend-tests = gitto;
  backend-clippy = rustClippy;
  backend-fmt = rustFmt;
  frontend-tests = pnpmCheck "tests" "test";
  frontend-format = pnpmCheck "format" "format:check";
  frontend-check = pnpmCheck "check" "check";
  frontend-build = pnpmCheck "build" "build";
  inherit gitto;
}
