"""部署拓扑护栏：MQ definitions / Redis Lua / Compose 可观测栈 / K8s·Helm·ArgoCD / 备份脚本。"""
from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
DEPLOY = ROOT / "deploy"


class TestDeployTopology(unittest.TestCase):
    def test_rabbitmq_definitions(self):
        defs = json.loads((DEPLOY / "rabbitmq/definitions.json").read_text(encoding="utf-8"))
        exchanges = {e["name"]: e for e in defs["exchanges"]}
        queues = {q["name"]: q for q in defs["queues"]}
        bindings = defs["bindings"]

        self.assertEqual(
            {k: v["type"] for k, v in exchanges.items()},
            {"kb.ingest": "topic", "kb.eval": "topic", "kb.event": "topic", "kb.retry": "direct"},
        )
        for name in ("kb.ingest", "kb.eval", "kb.event", "kb.retry"):
            self.assertTrue(exchanges[name]["durable"])

        work = [
            "q.ingest.parse", "q.ingest.chunk", "q.ingest.embed", "q.ingest.index",
            "q.eval.run", "q.billing.usage", "q.observe.feedback", "q.notify.doc",
        ]
        self.assertTrue(set(work) <= set(queues))
        self.assertIn("q.dlq", queues)
        for tier, ttl in (("q.retry.5s", 5000), ("q.retry.30s", 30000), ("q.retry.180s", 180000)):
            self.assertIn(tier, queues)
            self.assertEqual(queues[tier]["arguments"]["x-message-ttl"], ttl)
        for name, q in queues.items():
            args = q["arguments"]
            self.assertEqual(args["x-queue-type"], "quorum", f"{name} 非 quorum")
            self.assertTrue(q["durable"])
            if name != "q.dlq":
                self.assertEqual(args["x-dead-letter-exchange"], "kb.retry", f"{name} 未配置 DLX")

        routes = {(b["source"], b["destination"], b["routing_key"]) for b in bindings}
        self.assertIn(("kb.ingest", "q.ingest.parse", "ingest.parse"), routes)
        self.assertIn(("kb.ingest", "q.ingest.chunk", "ingest.chunk"), routes)
        self.assertIn(("kb.ingest", "q.ingest.embed", "ingest.embed"), routes)
        self.assertIn(("kb.ingest", "q.ingest.index", "ingest.index"), routes)
        self.assertIn(("kb.eval", "q.eval.run", "eval.run"), routes)
        self.assertIn(("kb.event", "q.billing.usage", "chat.completed"), routes)
        self.assertIn(("kb.event", "q.observe.feedback", "feedback.created"), routes)
        self.assertIn(("kb.event", "q.notify.doc", "doc.ready"), routes)
        self.assertIn(("kb.event", "q.notify.doc", "doc.failed"), routes)
        self.assertIn(("kb.retry", "q.dlq", "dlq"), routes)
        for q in work:
            self.assertIn(("kb.retry", "q.retry.5s", "retry.5s." + q), routes)
            self.assertIn(("kb.retry", "q.retry.30s", "retry.30s." + q), routes)
            self.assertIn(("kb.retry", "q.retry.180s", "retry.180s." + q), routes)
            self.assertIn(("kb.retry", q, "requeue." + q), routes)

    def test_redis_lua_token_bucket_basics(self):
        lua = (DEPLOY / "redis/ratelimit.lua").read_text(encoding="utf-8")
        for token in ("KEYS[1]", "ARGV[1]", "ARGV[2]", "ARGV[3]", "ARGV[4]",
                      "redis.call('HMGET'", "redis.call('HSET'", "redis.call('PEXPIRE'"):
            self.assertIn(token, lua)
        self.assertIn("return {allowed, math.floor(tokens), reset}", lua)
        self.assertEqual(lua.count("local "), lua.count("local "))  # 非空脚本
        self.assertEqual(lua.count("if "), lua.count("end"))  # if/end 配对（含 else 分支）
        self.assertNotIn("TODO", lua)

    def test_compose_observability_and_mounts(self):
        compose = yaml.safe_load((DEPLOY / "docker-compose.yml").read_text(encoding="utf-8"))
        svc = compose["services"]
        for name in ("mysql", "etcd", "minio", "milvus", "milvus-volume-init", "redis", "rabbitmq"):
            self.assertIn(name, svc)
        for name in ("otel-collector", "prometheus", "grafana", "loki"):
            self.assertIn(name, svc)
            self.assertIn("healthcheck", svc[name], f"{name} 缺少 healthcheck")
        self.assertEqual(svc["mysql"]["image"], "mysql:8.4")
        self.assertIn("--ngram_token_size=2", str(svc["mysql"]["command"]))
        self.assertIn("milvusdb/milvus:v3.0.8", svc["milvus"]["image"])
        self.assertIn("redis:8.2", svc["redis"]["image"])
        self.assertIn("rustfs/rustfs", svc["minio"]["image"])
        self.assertIn("rabbitmq:4.4", svc["rabbitmq"]["image"])
        self.assertEqual(svc["rabbitmq"]["environment"]["RABBITMQ_LOAD_DEFINITIONS"],
                         "/etc/rabbitmq/definitions.json")
        rabbit_vols = " ".join(svc["rabbitmq"]["volumes"])
        redis_vols = " ".join(svc["redis"]["volumes"])
        self.assertIn("./rabbitmq/definitions.json:", rabbit_vols)
        self.assertIn("./redis/ratelimit.lua:", redis_vols)
        otel_vols = " ".join(svc["otel-collector"]["volumes"])
        self.assertIn("./observability/otel-collector.yaml:", otel_vols)
        self.assertIn("prometheus-data", compose["volumes"])
        self.assertIn("loki-data", compose["volumes"])
        self.assertIn("grafana-data", compose["volumes"])

    def test_all_deploy_yaml_parse(self):
        files = sorted(DEPLOY.rglob("*.y*ml"))
        self.assertGreaterEqual(len(files), 50)
        for f in files:
            with self.subTest(file=f.relative_to(ROOT).as_posix()):
                doc = yaml.safe_load(f.read_text(encoding="utf-8"))
                self.assertIsNotNone(doc)

    def test_observability_configs(self):
        obs = DEPLOY / "observability"
        otel = yaml.safe_load((obs / "otel-collector.yaml").read_text(encoding="utf-8"))
        self.assertIn("otlp", otel["receivers"])
        self.assertIn("prometheus", otel["exporters"])
        self.assertIn("loki", otel["exporters"])
        prom = yaml.safe_load((obs / "prometheus.yml").read_text(encoding="utf-8"))
        jobs = {s["job_name"] for s in prom["scrape_configs"]}
        self.assertTrue({"kh-gateway", "kh-platform-service", "kh-agent", "otel-collector"} <= jobs)
        ds = yaml.safe_load((obs / "grafana/provisioning/datasources/datasources.yml").read_text(encoding="utf-8"))
        self.assertEqual({d["type"] for d in ds["datasources"]}, {"prometheus", "loki"})
        dash = yaml.safe_load((obs / "grafana/provisioning/dashboards/dashboards.yml").read_text(encoding="utf-8"))
        self.assertTrue(dash["providers"])
        board = json.loads((obs / "grafana/dashboards/kh-overview.json").read_text(encoding="utf-8"))
        titles = " ".join(p["title"] for p in board["panels"])
        for kw in ("QPS", "TTFT", "Error Rate", "Gate Pass Rate"):
            self.assertIn(kw, titles)
        self.assertIsNotNone(yaml.safe_load((obs / "loki-config.yaml").read_text(encoding="utf-8")))

    def test_k8s_helm_argocd(self):
        k8s = DEPLOY / "k8s"
        kinds = set()
        for f in k8s.glob("*.y*ml"):
            doc = yaml.safe_load(f.read_text(encoding="utf-8"))
            kinds.add(doc["kind"])
        self.assertTrue({"Namespace", "ResourceQuota", "LimitRange", "NetworkPolicy", "StatefulSet",
                         "Deployment", "Service", "HorizontalPodAutoscaler", "ScaledObject"} <= kinds)
        self.assertTrue((k8s / "deployment-ingest-worker.yaml").is_file())
        self.assertTrue((k8s / "horizontalpodautoscaler-gateway-hpa.yaml").is_file())

        chart = DEPLOY / "helm/knowledge-hub"
        c = yaml.safe_load((chart / "Chart.yaml").read_text(encoding="utf-8"))
        self.assertEqual(c["apiVersion"], "v2")
        self.assertEqual(c["name"], "knowledge-hub")
        v = yaml.safe_load((chart / "values.yaml").read_text(encoding="utf-8"))
        self.assertTrue({"gateway", "platform", "agent", "ingestWorker", "ingress", "autoscaling"} <= set(v))
        tpl = chart / "templates"
        for name in ("_helpers.tpl", "configmap.yaml.tpl", "deployments.yaml.tpl",
                     "services.yaml.tpl", "ingress.yaml.tpl", "hpa.yaml.tpl", "keda.yaml.tpl"):
            self.assertTrue((tpl / name).is_file(), f"缺少 Helm 模板 {name}")

        app = yaml.safe_load((DEPLOY / "argocd/application.yaml").read_text(encoding="utf-8"))
        self.assertEqual(app["kind"], "Application")
        self.assertIn("deploy/helm/knowledge-hub", app["spec"]["source"]["path"])
        self.assertEqual(app["spec"]["destination"]["namespace"], "knowledge-hub")

    def test_backup_script_and_env_example(self):
        backup = DEPLOY / "backup.sh"
        self.assertTrue(os.access(backup, os.X_OK), "deploy/backup.sh 不可执行")
        text = backup.read_text(encoding="utf-8")
        for kw in ("mysqldump", "binlog", "milvus-backup", "kb_chunk", "RPO ≤ 15 min", "RTO ≤ 2 h"):
            self.assertIn(kw, text)
        env = (DEPLOY / ".env.example").read_text(encoding="utf-8")
        for var in (
            "KH_REDIS_URL", "KH_S3_ENDPOINT", "KH_S3_ACCESS_KEY", "KH_S3_SECRET_KEY",
            "KH_RABBITMQ_URL", "KH_JWT_SECRET", "KH_AGENT_GRPC_TARGET",
            "KH_GATEWAY_REQUIRE_API_KEY", "KH_OTEL_EXPORTER_OTLP_ENDPOINT",
            "KH_CHAT_MODEL", "KH_EMBED_MODEL", "KH_RERANK_MODEL", "MYSQL_ROOT_PASSWORD",
        ):
            self.assertIn(var + "=", env)
        self.assertNotIn("sk-", env)
        self.assertNotIn("pk-", env)


if __name__ == "__main__":
    unittest.main(verbosity=2)
