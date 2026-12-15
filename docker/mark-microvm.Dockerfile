FROM nod-desktop-browser:experiment

USER root

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    SCREEN_WIDTH=1366 \
    SCREEN_HEIGHT=820 \
    SCREEN_DEPTH=24 \
    VNC_PORT=5900 \
    NOVNC_PORT=6080 \
    CHROMIUM_CDP_PORT=9222 \
    BROWSER_PROFILE_DIR=/data/browser-profile

RUN mkdir -p /data/browser-profile /workspace

COPY docker/microvm-entrypoint.sh /usr/local/bin/microvm-entrypoint.sh
RUN chmod +x /usr/local/bin/microvm-entrypoint.sh

EXPOSE 5900 6080 9222

WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/microvm-entrypoint.sh"]
