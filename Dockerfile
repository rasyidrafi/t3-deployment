FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY web-dist/ /srv/
COPY site/ /srv/
