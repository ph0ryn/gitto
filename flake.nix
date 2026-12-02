{
  description = "A read-only viewer for local Git repositories";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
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
          frontend = pkgs.stdenvNoCC.mkDerivation {
            pname = "gitto-frontend";
            inherit version;
            src = ./web;
            pnpmDeps = pkgs.fetchPnpmDeps {
              pname = "gitto-frontend";
              src = ./web;
              fetcherVersion = 5;
              hash = "sha256-EhHENTwtrxqkKiJfUY1JZEU3Trt2emtATWm8tOhCZkA=";
            };
            nativeBuildInputs = with pkgs; [
              nodejs
              pnpm
              pnpmConfigHook
            ];
            buildPhase = "pnpm build";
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
              pnpm check
              pnpm test --run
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
              nodejs
              pnpm
            ];
          };
        }
      );
    };
}
