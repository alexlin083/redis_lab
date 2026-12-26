#!/usr/bin/env bash
# hd-remote.sh：在 Lightsail 主機上執行的部署輔助腳本。
# 由本機的 deploy/hd 在每次 push／deploy／rollback／status 時上傳到 ~/<部署目錄>/.hd/hd-remote.sh 再透過 SSH 執行，
# 不需要手動安裝；請不要直接修改主機上的副本（下次執行時會被覆蓋）。
#
# 用法（由 deploy/hd 呼叫）：
#   hd-remote.sh <部署目錄> init
#   hd-remote.sh <部署目錄> load <tag> <image ID>
#   hd-remote.sh <部署目錄> deploy <tag> [--yes] [--force]
#   hd-remote.sh <部署目錄> rollback [tag] [--yes]
#   hd-remote.sh <部署目錄> status
#
# 版本的規則：image 以 redis-lab:<tag> 保存；compose.yaml 固定使用 :latest，
# 部署就是把 <tag> 指到 latest，上一版指到 prod-rb（回滾用）；版本資訊來自 image 的 GIT_TAG 標籤。
# 這台主機與 helpdesk 共用：本腳本只操作 redis-lab 的容器與 image，對 helpdesk 只讀取健康狀態。
set -euo pipefail

IMAGE=redis-lab
SERVICE=redis-lab
REDIS_IMAGE=redis:7-alpine
CONTAINER=redis-lab-redis-lab-1
HELPDESK_CONTAINERS='helpdesk-backend-1 helpdesk-web-1'
SHARED_NETWORK=helpdesk_default
MIN_MEMORY_MB=300
MIN_DISK_MB=1024
COMPOSE_FILES=(-f compose.yaml -f compose.prod.yaml)
TAG_PATTERN='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
KEEP_VERSIONS="${HD_KEEP_VERSIONS:-5}"

# 輸出訊息：info 一般步驟、warn 需要注意、die 中止並以非零結束。
info() { printf '  %s\n' "$*"; }
step() { printf '\n▶ %s\n' "$*"; }
warn() { printf '  ⚠️  %s\n' "$*" >&2; }
die() { printf '\n❌ %s\n' "$*" >&2; exit 1; }

# 詢問是否繼續；ASSUME_YES=1 時直接同意。預設答案由第二個參數決定（Y 或 N）。
confirm() {
  local question="$1" default="${2:-N}" answer
  if [ "${ASSUME_YES:-0}" = 1 ]; then return 0; fi
  if [ "$default" = Y ]; then read -r -p "  $question (Y/n) " answer || true; [ -z "$answer" ] || [[ "$answer" == [Yy]* ]]
  else read -r -p "  $question (y/N) " answer || true; [[ "$answer" == [Yy]* ]]; fi
}

# 檢查版本 tag 格式，避免把任意字串帶進 docker 指令。
valid_tag() { [[ "$1" =~ $TAG_PATTERN ]] || die "版本 tag 格式不正確：$1"; }

# 取得 image 的完整 ID；不存在時回空字串。
image_id() { sudo docker image inspect "$1" --format '{{.Id}}' 2>/dev/null || true; }

# 取得 image 的版本標籤（GIT_TAG）；沒有標籤的舊 image 回「未標記」。
image_version() {
  local value
  value="$(sudo docker image inspect "$1" --format '{{index .Config.Labels "GIT_TAG"}}' 2>/dev/null || true)"
  if [ -z "$value" ] || [ "$value" = '<no value>' ]; then echo '未標記'; else echo "$value"; fi
}

# 目前容器實際執行的 image ID（容器不存在時回空字串）。
running_id() { sudo docker inspect "$1" --format '{{.Image}}' 2>/dev/null || true; }

# 執行本專案的 docker compose（本機設定加上正式站的共用網路設定）。
compose() { sudo docker compose "${COMPOSE_FILES[@]}" "$@"; }

# 顯示 helpdesk 容器的狀態；有任何一個不是執行中或健康檢查失敗時回傳非零。不會操作這些容器。
helpdesk_health() {
  local name state bad=0
  for name in $HELPDESK_CONTAINERS; do
    state="$(sudo docker inspect "$name" --format '{{.State.Status}}{{if .State.Health}}／{{.State.Health.Status}}{{end}}' 2>/dev/null || echo 找不到)"
    info "${name}：$state"
    case "$state" in running|running／healthy) ;; *) bad=1 ;; esac
  done
  return "$bad"
}

# 部署後確認 helpdesk 沒有受影響。
check_helpdesk_after() {
  step '確認 helpdesk 沒有受影響'
  helpdesk_health || warn 'helpdesk 狀態異常！請立刻開網站確認；必要時在主機執行 cd ~/redis_lab && sudo docker compose -f compose.yaml -f compose.prod.yaml down 釋放資源'
}

# 以新的 latest 重建容器並等待健康檢查；失敗時回傳非零。
compose_up() {
  compose up -d --no-build --pull never --wait --wait-timeout 180
}

# 從啟動後的日誌確認新版本：等待 server.started 出現（最多 60 秒），檢查版本與啟動失敗事件，並列出重點欄位。
# 參數：日誌起始時間（UTC ISO）與預期版本（未標記的舊版傳空字串，略過版本比對）。
verify_startup() {
  local since="$1" expected="$2" logs started version tries=0
  while :; do
    logs="$(compose logs --no-log-prefix --since "$since" "$SERVICE" 2>/dev/null || true)"
    started="$(printf '%s\n' "$logs" | grep '"event":"server.started"' | tail -1 || true)"
    [ -n "$started" ] && break
    tries=$((tries + 1))
    [ "$tries" -ge 30 ] && { warn '60 秒內沒有看到 server.started，請執行 ./deploy/hd status 檢查'; return 1; }
    sleep 2
  done
  version="$(printf '%s' "$started" | grep -o '"version":"[^"]*"' | cut -d'"' -f4 || true)"
  if [ -n "$expected" ] && [ "$version" != "$expected" ]; then
    warn "server.started 的版本是「${version:-未標記}」，預期是 $expected"
    return 1
  fi
  local field
  for field in version commit; do
    info "$field: $(printf '%s' "$started" | grep -o "\"$field\":\"[^\"]*\"" | cut -d'"' -f4 || true)"
  done
  # 網站本身在 Redis 斷線時也算健康（Fail-Open），所以要另外確認限流真的有作用。
  tries=0
  until sudo docker exec "$CONTAINER" node -e "fetch('http://127.0.0.1:3200/api/health').then(r=>r.json()).then(b=>process.exit(b.redis?0:1),()=>process.exit(1))"; do
    tries=$((tries + 1))
    [ "$tries" -ge 10 ] && { warn '網站已啟動，但連不到 Redis，限流沒有作用'; return 1; }
    sleep 1
  done
  info 'Redis 連線正常'
  return 0
}

# 列出主機上所有版本 tag（依建立時間由新到舊）。
version_tags() {
  sudo docker image ls "$IMAGE" --format '{{.CreatedAt}}|{{.Tag}}' \
    | grep -E '\|[A-Za-z0-9][A-Za-z0-9._-]*-[0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[0-9]+$' | sort -r | cut -d'|' -f2 || true
}

# 清理舊版本：保留最新 KEEP_VERSIONS 個版本，以及目前執行中（latest）與回滾用（prod-rb）的版本；
# 只移除本專案的 tag，image 沒有其他 tag 時 Docker 才會刪除；主機與 helpdesk 共用，因此不執行 docker image prune。
prune_versions() {
  local keep_latest keep_rb count=0 tag removed=0
  keep_latest="$(image_id "$IMAGE:latest")"
  keep_rb="$(image_id "$IMAGE:prod-rb")"
  for tag in $(version_tags); do
    count=$((count + 1))
    [ "$count" -le "$KEEP_VERSIONS" ] && continue
    local id; id="$(image_id "$IMAGE:$tag")"
    if [ "$id" = "$keep_latest" ] || [ "$id" = "$keep_rb" ]; then continue; fi
    sudo docker rmi "$IMAGE:$tag" >/dev/null 2>&1 || true
    rm -rf ".hd/releases/$tag"
    removed=$((removed + 1))
  done
  info "保留最近 $KEEP_VERSIONS 個版本，這次清除 $removed 個舊版本"
}

# 確認磁碟空間足夠；空間用完會連帶影響 helpdesk。
check_disk() {
  local free; free="$(df -Pm / | awk 'NR==2 {print $4}')"
  info "可用磁碟：${free} MB"
  [ "$free" -ge "$MIN_DISK_MB" ] || die "磁碟空間不足（至少需要 ${MIN_DISK_MB} MB），已停止以免影響 helpdesk"
}

# 啟動時不自動下載 image，因此先確認主機上有 Redis；已經有就不更新，避免部署時順便換了 Redis 版本。
ensure_redis_image() {
  if [ -n "$(image_id "$REDIS_IMAGE")" ]; then info "$REDIS_IMAGE 已在主機上"; return 0; fi
  info "下載 ${REDIS_IMAGE}…"
  sudo docker pull -q "$REDIS_IMAGE" >/dev/null || die "無法下載 $REDIS_IMAGE"
}

# 第一次啟動會多用記憶體，先確認剩餘量；已在執行時是原地替換，只顯示不擋。
check_memory() {
  local free; free="$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)"
  info "可用記憶體：${free} MB"
  if [ -z "$(running_id "$CONTAINER")" ] && [ "$free" -lt "$MIN_MEMORY_MB" ]; then
    warn "可用記憶體低於 ${MIN_MEMORY_MB} MB，啟動後可能影響同一台主機的 helpdesk"
    confirm '仍要繼續？' N || die '已取消部署'
  fi
}

# init：建立 .env；已存在時不覆寫。Redis 密碼自動產生，只有程式會用到，不需要記住。
cmd_init() {
  [ ! -e .env ] || die '主機已經有 .env，不會覆寫。要修改請登入主機執行 nano ~/redis_lab/.env，再重新 deploy（加上 --force）'
  step '建立主機的 .env'
  local password; password="$(openssl rand -hex 24)"
  [ "${#password}" = 48 ] || die '無法產生密碼'
  (umask 077; printf 'REDIS_PASSWORD=%s\nRATE_LIMIT=10\nRATE_WINDOW_SECONDS=10\n' "$password" > .env)
  printf '\n✅ 已建立 .env（只有你的帳號可以讀取）\n'
}

# load：解壓並載入 push 上傳的 image，核對 image ID 與本機建置的一致，成功後刪除壓縮檔以節省空間。
cmd_load() {
  local tag="$1" id="$2" archive
  valid_tag "$tag"
  archive=".hd/releases/$tag/image.tar.gz"
  [ -f "$archive" ] || die "找不到 ${archive}，上傳可能沒有完成"
  step "載入 image（${tag}）"
  check_disk
  gunzip -c "$archive" | sudo docker load
  [ "$(image_id "$IMAGE:$tag")" = "$id" ] || die "主機上 $IMAGE:$tag 的 ID 和本機建置的不同"
  rm -f "$archive"
  info "image ID 與本機一致：${id:7:12}"
}

# 比對 .env.example 與 .env 的設定名稱（不讀取值），列出 .env 缺少的項目；有缺少時詢問是否繼續。
check_env_keys() {
  local example="$1" missing
  [ -f .env ] || die '主機還沒有 .env，請先執行 ./deploy/hd init'
  [ -f "$example" ] || { warn "找不到 ${example}，略過 .env 檢查"; return 0; }
  missing="$(grep -oE '^[A-Z][A-Z0-9_]*=' "$example" | tr -d '=' | sort -u | while read -r key; do
    grep -qE "^${key}=" .env || echo "$key"; done)"
  if [ -n "$missing" ]; then
    warn "這個版本的 .env.example 有以下設定，但主機的 .env 沒有（有預設值的可以不加）："
    printf '      %s\n' $missing >&2
    confirm '仍要繼續部署？' N || die '已取消。請先依文件更新主機的 .env'
  else
    info '.env 包含這個版本範本列出的所有設定名稱'
  fi
  # 只檢查有沒有填，不顯示值。
  grep -qE '^REDIS_PASSWORD=.{32,}' .env || die '.env 的 REDIS_PASSWORD 至少要 32 字元'
}

# compose 設定有變更時顯示差異，確認後備份舊檔再換上新版；第一次部署直接放入。備份過的檔名記在 COMPOSE_CHANGED，啟動失敗回滾時還原。
COMPOSE_CHANGED=''
sync_compose() {
  local release="$1" tag="$2" name
  for name in compose.yaml compose.prod.yaml; do
    [ -f "$release/$name" ] || die "找不到 $release/${name}，請重新執行 push"
    if [ ! -f "$name" ]; then cp "$release/$name" "$name"; info "已放入 $name"; continue; fi
    if cmp -s "$release/$name" "$name"; then info "$name 沒有變更"; continue; fi
    warn "這個版本的 $name 與主機上的不同："
    diff -u "$name" "$release/$name" >&2 || true
    confirm "套用新的 ${name}？（會先備份舊檔）" N || die '已取消部署'
    cp "$name" "$name.before-$tag"
    COMPOSE_CHANGED="$COMPOSE_CHANGED $name"
    cp "$release/$name" "$name"
    info "已備份為 $name.before-$tag 並套用新版"
  done
}

# 啟動失敗時的處理：顯示最近日誌，有上一版時詢問是否回滾（一併還原 compose 設定），第一次部署則詢問是否停止容器。
on_failure() {
  local tag="$1" name
  warn '新版本沒有正常啟動，最近的日誌：'
  compose logs --tail=30 "$SERVICE" >&2 || true
  if [ -n "$(image_id "$IMAGE:prod-rb")" ] && confirm '要立即回滾到上一版（prod-rb）嗎？' Y; then
    for name in $COMPOSE_CHANGED; do cp "$name.before-$tag" "$name"; info "已還原舊的 $name"; done
    sudo docker tag "$IMAGE:prod-rb" "$IMAGE:latest"
    compose_up && info "已回滾到 $(image_version "$IMAGE:latest")" || warn '回滾後仍無法啟動，請登入主機排查'
  elif confirm '要停止這個沒有正常啟動的容器嗎？（避免一直重啟占用主機資源）' Y; then
    compose down || true
  fi
  check_helpdesk_after
  exit 1
}

# deploy：把指定版本換成 latest 並重建容器；上一版保留為 prod-rb。
cmd_deploy() {
  local tag="$1" force="${2:-0}" target since previous release=".hd/releases/$1"
  valid_tag "$tag"
  target="$(image_id "$IMAGE:$tag")"
  [ -n "$target" ] || die "主機上沒有 $tag 的 image，請先執行 ./deploy/hd push $tag"
  if [ "$(running_id "$CONTAINER")" = "$target" ] && [ "$force" != 1 ]; then
    info "目前執行中的已經是 ${tag}，不需要部署（要強制重建請加 --force）"; exit 10
  fi
  previous=''
  [ -z "$(image_id "$IMAGE:latest")" ] || previous="$(image_version "$IMAGE:latest")"

  step '檢查主機與 helpdesk'
  helpdesk_health || { warn 'helpdesk 目前就不是正常狀態，建議先處理'; confirm '仍要繼續？' N || die '已取消部署'; }
  sudo docker network inspect "$SHARED_NETWORK" >/dev/null 2>&1 || die "找不到 Docker 網路 ${SHARED_NETWORK}，請確認 helpdesk 正在執行"
  check_disk
  check_memory
  ensure_redis_image

  step '檢查設定'
  check_env_keys "$release/.env.example"
  sync_compose "$release" "$tag"

  step "部署 ${tag}（目前版本：${previous:-無，第一次部署}）"
  confirm "確定要把 redis-lab 換成 ${tag}？只會中斷 redis-lab，不會動到 helpdesk" Y || die '已取消部署'
  # 強制重建同一版時不覆寫 prod-rb，否則會失去真正的上一版。
  if [ -n "$previous" ] && [ "$(image_id "$IMAGE:latest")" != "$target" ]; then
    sudo docker tag "$IMAGE:latest" "$IMAGE:prod-rb"; info "目前版本已保留為 prod-rb（${previous}），可用 ./deploy/hd rollback 換回"
  fi
  sudo docker tag "$IMAGE:$tag" "$IMAGE:latest"
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if [ "$force" = 1 ]; then compose up -d --no-build --pull never --force-recreate --wait --wait-timeout 180 || on_failure "$tag"; else compose_up || on_failure "$tag"; fi
  compose ps

  step '確認啟動日誌'
  verify_startup "$since" "$tag" || on_failure "$tag"
  echo "$tag" > .hd/current

  step '清理舊版本'
  prune_versions
  check_helpdesk_after
  printf '\n✅ redis-lab 已更新為 %s\n' "$tag"
}

# rollback：沒有指定版本時換回 prod-rb（再執行一次會換回原本的版本）；指定版本時換成該版本。
cmd_rollback() {
  local target="${1:-prod-rb}" target_version current_id since
  [ "$target" = prod-rb ] || valid_tag "$target"
  [ -n "$(image_id "$IMAGE:$target")" ] || die "主機上沒有 $target 的 image"
  target_version="$(image_version "$IMAGE:$target")"
  current_id="$(image_id "$IMAGE:latest")"
  [ "$current_id" != "$(image_id "$IMAGE:$target")" ] || { info "目前已經是 $target_version"; return 0; }
  step "回滾：$(image_version "$IMAGE:latest") → $target_version"
  confirm '確定要回滾？只會中斷 redis-lab' Y || die '已取消回滾'
  sudo docker tag "$IMAGE:latest" "$IMAGE:hd-rollback-tmp"
  sudo docker tag "$IMAGE:$target" "$IMAGE:latest"
  sudo docker tag "$IMAGE:hd-rollback-tmp" "$IMAGE:prod-rb"
  sudo docker rmi "$IMAGE:hd-rollback-tmp" >/dev/null
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  compose_up || die '回滾後容器沒有通過健康檢查，請登入主機排查（sudo docker compose -f compose.yaml -f compose.prod.yaml logs --tail=50）'
  compose ps
  step '確認啟動日誌'
  if [ "$target_version" = '未標記' ]; then verify_startup "$since" '' || true; else verify_startup "$since" "$target_version" || true; fi
  echo "$target_version" > .hd/current
  check_helpdesk_after
  printf '\n✅ 已回滾到 %s；剛才的版本保留為 prod-rb\n' "$target_version"
}

# status：容器狀態、目前與回滾版本、主機上可用的版本與磁碟空間。
cmd_status() {
  step '容器狀態'
  if [ -f compose.yaml ] && [ -f compose.prod.yaml ] && [ -f .env ]; then compose ps; else info '尚未部署'; fi
  step '版本'
  if [ -n "$(image_id "$IMAGE:latest")" ]; then info "執行中（latest）：$(image_version "$IMAGE:latest")"; else info '執行中（latest）：無'; fi
  if [ -n "$(image_id "$IMAGE:prod-rb")" ]; then info "回滾用（prod-rb）：$(image_version "$IMAGE:prod-rb")"; else info '回滾用（prod-rb）：無'; fi
  local tags; tags="$(version_tags)"
  if [ -n "$tags" ]; then info '主機上可部署的版本（新到舊）：'; printf '      %s\n' $tags; else info '主機上沒有已上傳的版本'; fi
  step '主機資源'
  df -h / | sed 's/^/  /'
  free -m | sed 's/^/  /'
  step 'helpdesk 健康狀態'
  helpdesk_health || warn 'helpdesk 狀態異常'
}

main() {
  local dir="${1:?缺少部署目錄}" action="${2:?缺少動作}"
  shift 2
  cd "$HOME/$dir" || die "找不到部署目錄 ~/$dir"
  mkdir -p .hd/releases
  local args=() force=0 arg
  for arg in "$@"; do
    case "$arg" in
      --yes|-y) ASSUME_YES=1 ;;
      --force) force=1 ;;
      *) args+=("$arg") ;;
    esac
  done
  case "$action" in
    init) cmd_init ;;
    load) cmd_load "${args[@]}" ;;
    deploy) cmd_deploy "${args[0]:?缺少版本 tag}" "$force" ;;
    rollback) cmd_rollback "${args[0]:-}" ;;
    status) cmd_status ;;
    *) die "不支援的動作：$action" ;;
  esac
}

main "$@"
