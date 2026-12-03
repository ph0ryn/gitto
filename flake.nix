{
  description = "A read-only viewer for local Git repositories";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  inputs.bun2nix = {
    # https://github.com/nix-community/bun2nix/pull/110 adds Bun lockfile v2 support.
    url = "github:Mic92/bun2nix/0456acb1b7394fc14c414b056aa889df5124943a";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      bun2nix,
    }:
    let
      forAllSystems = nixpkgs.lib.genAttrs [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      mkGitto =
        pkgs:
        let
          version = "1.0.1";
          bunTools = bun2nix.packages.${pkgs.stdenv.buildPlatform.system}.default;
          frontend = pkgs.stdenvNoCC.mkDerivation {
            pname = "gitto-frontend";
            inherit version;
            src = ./web;
            nativeBuildInputs = [ bunTools.hook ];
            bunDeps = bunTools.fetchBunDeps { bunNix = ./web/bun.nix; };
            bunInstallFlags = [
              "--linker=isolated"
              "--frozen-lockfile"
              "--offline"
            ]
            ++ pkgs.lib.optional pkgs.stdenv.buildPlatform.isDarwin "--backend=symlink";
            buildPhase = "bun run --bun build";
            installPhase = "cp -r dist $out";
          };
          gitto = pkgs.buildGoModule {
            pname = "gitto";
            inherit version;
            src = self;
            vendorHash = "sha256-K8UhSbtLVIoVPsl2q46J0JbyOEUm41BUmvQqt9OrnhE=";
            subPackages = [ "cmd/gitto" ];
            ldflags = [
              "-s"
              "-w"
              "-X github.com/ph0ryn/gitto/internal/version.Version=${version}"
            ];
            postConfigure = "cp -r ${frontend} web/dist";
            doCheck = false;
            passthru = { inherit frontend; };
            meta.mainProgram = "gitto";
          };
        in
        gitto;
    in
    {
      overlays.default = final: _prev: {
        gitto = mkGitto final;
      };

      packages = forAllSystems (
        system:
        let
          gitto = mkGitto nixpkgs.legacyPackages.${system};
        in
        {
          inherit gitto;
          default = gitto;
        }
      );

      apps = forAllSystems (
        system:
        let
          gitto = {
            type = "app";
            program = "${self.packages.${system}.gitto}/bin/gitto";
            meta.description = "Browse a local Git repository";
          };
        in
        {
          inherit gitto;
          default = gitto;
        }
      );

      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          gitto = self.packages.${system}.gitto;
        in
        {
          go = gitto.overrideAttrs {
            doCheck = true;
            nativeCheckInputs = [ pkgs.git ];
            __darwinAllowLocalNetworking = true;
            checkPhase = "go test -race ./...";
          };
          web = gitto.frontend.overrideAttrs {
            doCheck = true;
            checkPhase = ''
              bun run --bun check
              bun run --bun test --run
            '';
          };
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              git
              go
              bun
            ];
          };
        }
      );
    };
}
