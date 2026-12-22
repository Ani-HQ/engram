cask "engram" do
  version "0.2.0"
  sha256 "24f823f436a8ff7e4f8cbfa66ff0943c9636473eaa150781389d8ae9467e4b97"

  url "https://github.com/Ani-HQ/engram/releases/download/v#{version}/Edith-macOS-arm64.dmg"
  name "Edith"
  desc "Menu-bar local hub, Keychain credential store, and 2-5ms hooks for Edith"
  homepage "https://engram.ani.computer"

  depends_on macos: ">= :sonoma"

  app "Edith.app"
  binary "#{appdir}/Edith.app/Contents/MacOS/engramd"
  binary "#{appdir}/Edith.app/Contents/MacOS/engram-hook"

  zap trash: [
    "~/.local/share/engram",
    "~/Library/Preferences/computer.ani.edith.menubar.plist",
    "~/Library/Preferences/computer.ani.engram.menubar.plist",
  ]
end
