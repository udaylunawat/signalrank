"""Download signed Debian packages into private user-owned storage; never alter system packages."""
from pathlib import Path
import shutil, subprocess, os
root = Path("private/browser-deps").resolve()
for p in ("lists/partial","archives/partial","root"):
    (root/p).mkdir(parents=True, exist_ok=True)
(root/"sources.list").write_text("deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://deb.debian.org/debian bookworm main\ndeb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://deb.debian.org/debian-security bookworm-security main\n")
shutil.copyfile("/var/lib/dpkg/status",root/"status")
opts = ["-o", "Dir::Etc::sourcelist="+str(root/"sources.list"), "-o","Dir::Etc::sourceparts=-",
        "-o","Dir::State::lists="+str(root/"lists"),"-o","Dir::State::status="+str(root/"status"),
        "-o","Dir::Cache::archives="+str(root/"archives"),"-o","Dir::Cache::pkgcache=",
        "-o","Dir::Cache::srcpkgcache=","-o","Debug::NoLocking=1",
        "-o","APT::Update::Post-Invoke::=","-o","APT::Update::Post-Invoke-Success::=",
        "-o","APT::Install-Recommends=false","-o","Acquire::Languages=none"]
def apt(*args):
    subprocess.run(["apt-get",*opts,*args],check=True)
apt("update")
packages = """libatomic1 libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 libfontconfig1 libfreetype6 fonts-liberation""".split()
apt("--download-only","-y","install",*packages)
for deb in sorted((root/"archives").glob("*.deb")):
    subprocess.run(["dpkg-deb","-x",str(deb),str(root/"root")],check=True)
libdirs = [root/"root/usr/lib/aarch64-linux-gnu",root/"root/lib/aarch64-linux-gnu",root/"root/usr/lib"]
env = {**os.environ,"LD_LIBRARY_PATH":":".join(str(p) for p in libdirs)}
browser = next(Path("private/browser-binaries/python").glob("chromium_headless_shell-*/chrome-headless-shell-linux-arm64/chrome-headless-shell"))
result=subprocess.run(["ldd",str(browser)],env=env,capture_output=True,text=True,check=True)
missing=[line.strip() for line in result.stdout.splitlines() if "not found" in line]
print("PACKAGES",len(list((root/"archives").glob("*.deb"))),"MISSING",missing,flush=True)
if missing: raise SystemExit(1)
