#!/usr/bin/env bash
# ============================================================================
# KnowledgeHub 备份与恢复脚本（对齐 v1.0 10.2 容灾 / 12 非功能指标）
#
# 目标：RPO ≤ 15 min，RTO ≤ 2 h
#   - MySQL 为唯一真相源（元数据 + chunk 文本）；每日全备 + binlog 每 15 min 增量
#   - Milvus 定期快照（向量索引可重建）；快照损坏时从 MySQL kb_chunk 文本重建索引
#   - 建议 crontab：
#     0 2 * * *   KH_BACKUP_MODE=full   /path/to/deploy/backup.sh >> /var/log/kh-backup.log 2>&1
#     */15 * * * * KH_BACKUP_MODE=binlog /path/to/deploy/backup.sh >> /var/log/kh-backup.log 2>&1
#     0 4 * * 0   KH_BACKUP_MODE=milvus /path/to/deploy/backup.sh >> /var/log/kh-backup.log 2>&1
#
# 恢复（RTO ≤ 2h 演练口径）：
#   1) mysql -h"$KH_MYSQL_HOST" -u"$KH_MYSQL_USER" -p"$KH_MYSQL_PASSWORD" "$KH_MYSQL_DB" < full.sql
#   2) mysqlbinlog --start-datetime="..." binlog.* | mysql ...     # 前滚至故障点
#   3) 若 Milvus 异常：优先 milvus-backup restore；否则以 MySQL kb_chunk 重建 collection
#      （见 rebuild_from_mysql_chunks 说明，向量可由 KH_EMBED_* 批量重算）
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_ROOT="${KH_BACKUP_ROOT:-/var/backups/knowledge-hub}"
MODE="${KH_BACKUP_MODE:-full}"
RETENTION_DAYS="${KH_BACKUP_RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

KH_MYSQL_HOST="${KH_MYSQL_HOST:-127.0.0.1}"
KH_MYSQL_PORT="${KH_MYSQL_PORT:-3306}"
KH_MYSQL_USER="${KH_MYSQL_USER:-kh}"
KH_MYSQL_PASSWORD="${KH_MYSQL_PASSWORD:-kh_pwd}"
KH_MYSQL_DB="${KH_MYSQL_DB:-knowledge_hub}"
KH_MILVUS_URI="${KH_MILVUS_URI:-http://127.0.0.1:19530}"
KH_MILVUS_BACKUP_BIN="${KH_MILVUS_BACKUP_BIN:-milvus-backup}"
KH_CONTAINER_MYSQL="${KH_CONTAINER_MYSQL:-kh-mysql}"

log() { printf '[%s] %s\n' "$STAMP" "$*" >&2; }

prepare_dirs() {
  mkdir -p "${BACKUP_ROOT}/mysql/full" "${BACKUP_ROOT}/mysql/binlog" "${BACKUP_ROOT}/milvus"
}

mysql_full() {
  local out="${BACKUP_ROOT}/mysql/full/${KH_MYSQL_DB}-${STAMP}.sql.gz"
  log "MySQL 每日全备 -> ${out}"
  # --single-transaction 保证 InnoDB 一致性；--master-data=2 记录 binlog 位点便于前滚；
  # --flush-logs 切出新的 binlog 文件，使 RPO 可收敛到 15 min。
  if docker ps --format '{{.Names}}' | grep -qx "${KH_CONTAINER_MYSQL}"; then
    docker exec "${KH_CONTAINER_MYSQL}" \
      mysqldump -uroot -p"${MYSQL_ROOT_PASSWORD:-kh_root_pwd}" \
        --single-transaction --master-data=2 --routines --triggers --hex-blob \
        --flush-logs --databases "${KH_MYSQL_DB}" | gzip > "${out}"
  else
    mysqldump -h"${KH_MYSQL_HOST}" -P"${KH_MYSQL_PORT}" \
      -u"${KH_MYSQL_USER}" -p"${KH_MYSQL_PASSWORD}" \
      --single-transaction --master-data=2 --routines --triggers --hex-blob \
      --flush-logs --databases "${KH_MYSQL_DB}" | gzip > "${out}"
  fi
  log "全备完成：$(du -h "${out}" | cut -f1)"
}

mysql_binlog() {
  # binlog 增量：每 15 min 拉取自上次位点以来的 binlog（保证 RPO ≤ 15 min）。
  # 若 MySQL 开启 binlog_row_image=FULL，可直接 mysqlbinlog --read-from-remote-server --raw
  # 落盘；生产建议搭配 mysqlbinlog --start-datetime 精确前滚。
  local out="${BACKUP_ROOT}/mysql/binlog"
  log "MySQL binlog 增量拉取 -> ${out}（目标间隔 ≤ 15 min）"
  if docker ps --format '{{.Names}}' | grep -qx "${KH_CONTAINER_MYSQL}"; then
    docker exec "${KH_CONTAINER_MYSQL}" sh -c \
      'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "SHOW BINARY LOGS" | awk "{print \$1}"' \
      | while IFS= read -r logfile; do
          [ -n "${logfile}" ] || continue
          [ -f "${out}/${logfile}" ] || docker cp "${KH_CONTAINER_MYSQL}:/var/lib/mysql/${logfile}" "${out}/${logfile}"
        done
  else
    mysqlbinlog --read-from-remote-server --raw --host="${KH_MYSQL_HOST}" \
      --port="${KH_MYSQL_PORT}" --user="${KH_MYSQL_USER}" \
      --password="${KH_MYSQL_PASSWORD}" --result-file="${out}/" binlog.000001 2>/dev/null \
      || log "远程 binlog 拉取失败，请确认 MySQL 已开启 log_bin 与 REPLICATION SLAVE 权限"
  fi
}

milvus_snapshot() {
  local name="kh_snapshot_${STAMP}"
  log "Milvus 快照 -> ${name} (${KH_MILVUS_URI})"
  if command -v "${KH_MILVUS_BACKUP_BIN}" >/dev/null 2>&1; then
    "${KH_MILVUS_BACKUP_BIN}" create -c "${name}"
  else
    log "未安装 milvus-backup CLI；跳过快照。"
    log "兜底方案：MySQL 的 kb_chunk 表保存全部 chunk 原文与元数据，"
    log "可调用 ai/agent/chunking.py 与 KH_EMBED_* 批量重算向量并重建 Milvus collection kh_chunk"
    log "（双写 + kb.active_index_version 原子切换，不中断在线问答）。"
  fi
}

cleanup() {
  log "清理 ${RETENTION_DAYS} 天前的备份"
  find "${BACKUP_ROOT}" -type f -mtime "+${RETENTION_DAYS}" -delete
}

[ "${MODE}" = "dry-run" ] || prepare_dirs

case "${MODE}" in
  full)   mysql_full; mysql_binlog ;;
  binlog) mysql_binlog ;;
  milvus) milvus_snapshot ;;
  all)    mysql_full; mysql_binlog; milvus_snapshot; cleanup ;;
  dry-run)
    log "dry-run: mode=${MODE} root=${BACKUP_ROOT} db=${KH_MYSQL_DB} milvus=${KH_MILVUS_URI}"
    ;;
  *) log "未知 KH_BACKUP_MODE=${MODE}（可选 full|binlog|milvus|all|dry-run）"; exit 2 ;;
esac
log "完成"
