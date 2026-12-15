#!/bin/bash
# Ubuntu 24.04, root. Usage: bash deploy/install.sh HOST CERT_DIRECTORY NODE_BINARY DEPLOY_PUBLIC_KEY_FILE
set -euo pipefail
[[ "$EUID" = 0 && "$#" = 4 ]] || exit 2
host=$1 cert=$2 node=$3 key=$4
[[ "$host" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ && "$cert" =~ ^/[a-zA-Z0-9_./-]+$ ]]
test -f "$cert/fullchain.pem" && test -f "$cert/privkey.pem" || exit 2
test -x "$node"
[[ $(cut -d' ' -f1 "$key") == ssh-ed25519 ]]
ssh-keygen -lf "$key" >/dev/null
here=$(cd "$(dirname "$0")" && pwd)
app=starspace-studio
deployer=starspace-deploy
state=/var/lib/$app
config=/etc/$app
root=/srv/starspace
for bin in sudo python3 nginx systemctl openssl visudo; do command -v "$bin" >/dev/null; done
if [[ ! -f /usr/share/fonts/opentype/starspace-studio/NotoSansCJKsc-Regular.otf ]]; then
    bash "$here/fonts.sh"
fi
if ! id "$app" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$state" --no-create-home --shell /usr/sbin/nologin "$app"
fi
if ! id "$deployer" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$root" --no-create-home --shell /bin/sh "$deployer"
fi
[[ $(getent passwd "$deployer" | cut -d: -f6) == "$root" ]]
[[ $(getent passwd "$app" | cut -d: -f6) == "$state" ]]
install -d -o root -g root -m 0755 "$root" "$root/.ssh"
install -d -o "$deployer" -g "$deployer" -m 0755 "$root/releases"
install -d -o root -g "$app" -m 0750 "$state" "$state/data"
install -d -o "$app" -g "$app" -m 0700 "$state/private-images" "$state/data"/{db,tenants,runtime,models,weights,logs}
install -d -o root -g root -m 0700 "$config"
install -d -o root -g root -m 0755 /usr/local/libexec
if [[ ! -e "$config/server.env" ]]; then
  touch "$root/.initializing"
  (
    umask 077
    envfile=$(mktemp "$config/env.XXXXXXXX")
    {
      printf '%s\n' 'NODE_ENV=production' 'APP_RUNTIME_MODE=cloud' 'HOST=127.0.0.1' 'PORT=3018'
      printf '%s\n' "CORS_ORIGINS=https://$host:8443" "PUBLIC_ORIGINS=https://$host:8443"
      printf '%s\n' "STORAGE_ROOT=$state/data" "STARSPACE_IMAGE_DIR=$state/private-images"
      for name in JWT_ACCESS_SECRET IMAGE_URL_SIGN_SECRET ENCRYPTION_MASTER_KEY; do
        printf '%s=%s\n' "$name" "$(openssl rand -hex 48)"
      done
    } > "$envfile"
    mv -T "$envfile" "$config/server.env"
  )
fi
if [[ "$node" != /usr/local/bin/starspace-node ]]; then
  install -m 0755 -o root -g root "$node" /usr/local/bin/starspace-node.new
  mv -Tf /usr/local/bin/starspace-node.new /usr/local/bin/starspace-node
fi
runuser -u "$app" -- /usr/local/bin/starspace-node -e 'const [a,b,c] = process.versions.node.split(".").map(Number);if(a!==24 || b<22 || (b===22 && c<3))process.exit(1)'
install -m 0755 "$here/receive.py" /usr/local/libexec/starspace-receive
install -m 0755 "$here/switch.sh" /usr/local/sbin/starspace-switch
install -m 0644 "$here/starspace-studio.service" /etc/systemd/system/starspace-studio.service
printf '%s\n' "$deployer ALL=(root) NOPASSWD: /usr/local/sbin/starspace-switch ^(deploy|rollback) [0-9a-f]{40}$" > "$config/sudoers"
visudo -cf "$config/sudoers"
install -m 0440 "$config/sudoers" /etc/sudoers.d/starspace-studio
printf 'restrict,command="/usr/local/libexec/starspace-receive" ssh-ed25519 %s studio-ci\n' \
  "$(awk 'NR==1 {print $2}' "$key")" > "$root/.ssh/authorized_keys"
chmod 0644 "$root/.ssh/authorized_keys"
systemctl daemon-reload
systemctl enable starspace-studio.service
site=/etc/nginx/conf.d/starspace-studio.conf
sed -e "s|@HOST@|$host|g" -e "s|@CERT@|$cert|g" "$here/studio.nginx.conf" > "$config/nginx.new"
if [[ -e $site ]]; then cp -p "$site" "$config/nginx.previous"; fi
install -m 0644 "$config/nginx.new" "$site"
if ! nginx -t; then
  if [[ -e "$config/nginx.previous" ]]; then cp -p "$config/nginx.previous" "$site"
  else mv "$site" "$config/nginx.invalid"; fi
  exit 1
fi
systemctl reload nginx
echo 'Studio host configured. Initialize the administrator once, after first release.'
