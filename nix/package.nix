{
  pkgs,
  frontend,
  version,
}:

pkgs.rustPlatform.buildRustPackage {
  pname = "gitto";
  inherit version;
  src = pkgs.lib.fileset.toSource {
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

  cargoLock.lockFile = ../Cargo.lock;

  nativeBuildInputs = [
    pkgs.makeWrapper
  ];

  nativeCheckInputs = [
    pkgs.git
  ];

  preBuild = ''
    mkdir -p frontend/dist
    cp -r ${frontend}/dist/. frontend/dist/
  '';

  postFixup = ''
    wrapProgram "$out/bin/gitto" \
      --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git ]}
  '';

  doCheck = true;
}
