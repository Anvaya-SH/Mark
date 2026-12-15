# shellcheck shell=sh
# Installed as /etc/profile.d/mark.sh. Debian's /etc/profile resets PATH for
# every login shell (`bash -l`, `docker exec <c> bash -l`, ssh, the terminal
# tool's background `bash -lic`), dropping the image's ENV PATH dirs, so bare
# `mark` exits 127 there. Put them back in the ENV PATH order; dirs a login
# PATH already lists keep their position.
for __mark_p in /opt/data/.local/bin /opt/mark/.venv/bin /opt/mark/bin; do
    case ":$PATH:" in
        *":$__mark_p:"*) ;;
        *) PATH="$__mark_p:$PATH" ;;
    esac
done
unset __mark_p
export PATH
