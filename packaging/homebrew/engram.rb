cask "engram" do
  version "0.1.0"
  sha256 "4a6f242a5a3ce5643a68e2fe89b55b076115e9ffc4987f8f3017a28c9c531d43"

  url "https://github.com/Ani-HQ/engram/releases/download/v#{version}/Engram-macOS-arm64.dmg"
  name "Engram"
  desc "Menu-bar local hub, Keychain credential store, and 2-5ms hooks for Engram"
  homepage "https://engram.ani.computer"

  depends_on macos: ">= :sonoma"

  app "Engram.app"
  binary "#{appdir}/Engram.app/Contents/MacOS/engramd"
  binary "#{appdir}/Engram.app/Contents/MacOS/engram-hook"

  zap trash: [
    "~/.local/share/engram",
    "~/Library/Preferences/computer.ani.engram.menubar.plist",
  ]
end
