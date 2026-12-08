import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import call, patch

spec = importlib.util.spec_from_file_location(
    "routing", Path(__file__).resolve().parents[1] / "deploy/install-routing.py"
)
routing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routing)


class RouteMigrationTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.host = "discord.impl1113.dev"
        self.site = root / "sites-available" / self.host
        self.link = root / "sites-enabled" / self.host
        self.site.parent.mkdir()
        self.link.parent.mkdir()
        self.old = routing.vhost(self.host, ())
        self.site.write_text(self.old)
        self.site.chmod(0o640)
        self.link.symlink_to(self.site)
        config = root / "tunnel.yml"
        self.ingress = routing.with_route("ingress:\n  - service: http_status:404\n", self.host)
        config.write_text(self.ingress)
        self.enterContext(patch.object(routing, "NGINX", root))
        self.enterContext(patch.object(routing, "CONFIG", config))
        self.run = self.enterContext(patch.object(routing, "run"))
        self.origin = self.enterContext(patch.object(routing, "wait_for_origin"))
        self.recovery = self.enterContext(patch.object(routing.subprocess, "run"))

    def test_migration_is_scoped_and_idempotent(self):
        routing.install(self.host)
        new = self.site.read_text()
        self.assertIn("location = /github/releases {\n        client_max_body_size 4m;", new)
        self.assertIn("location = /github/activity {\n        client_max_body_size 4m;", new)
        self.assertEqual(new.count("client_max_body_size 4m;"), 2)
        self.assertIn("client_max_body_size 64k;", new)
        self.assertEqual(self.site.stat().st_mode & 0o777, 0o640)
        self.assertEqual(routing.CONFIG.read_text(), self.ingress)
        self.assertEqual(self.run.call_args_list.count(call("systemctl", "reload", "nginx")), 1)
        self.assertNotIn(call("systemctl", "restart", "cloudflared"), self.run.call_args_list)
        self.run.reset_mock()
        routing.install(self.host)
        self.assertNotIn(call("systemctl", "reload", "nginx"), self.run.call_args_list)

    def test_upgrades_release_only_config(self):
        self.site.write_text(routing.vhost(self.host, ("/github/releases",)))
        routing.install(self.host)
        self.assertEqual(self.site.read_text(), routing.vhost(self.host))
        self.assertIn(call("systemctl", "reload", "nginx"), self.run.call_args_list)
        self.assertNotIn(call("systemctl", "restart", "cloudflared"), self.run.call_args_list)

    def test_failure_after_reload_restores_previous_config(self):
        self.origin.side_effect = RuntimeError("origin unavailable")
        with self.assertRaises(RuntimeError):
            routing.install(self.host)
        self.assertEqual(self.site.read_text(), self.old)
        self.assertEqual(self.site.stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.link.resolve(), self.site)
        self.recovery.assert_called_once_with(["systemctl", "reload", "nginx"])

    def test_validation_failure_restores_previous_config_before_reload(self):
        self.run.side_effect = [None, RuntimeError("nginx -t failed")]
        with self.assertRaises(RuntimeError):
            routing.install(self.host)
        self.assertEqual(self.site.read_text(), self.old)
        self.recovery.assert_not_called()

    def test_reload_failure_restores_and_reloads_previous_config(self):
        self.run.side_effect = [None, None, RuntimeError("nginx reload failed")]
        with self.assertRaises(RuntimeError):
            routing.install(self.host)
        self.assertEqual(self.site.read_text(), self.old)
        self.recovery.assert_called_once_with(["systemctl", "reload", "nginx"])

    def test_custom_config_is_untouched(self):
        custom = self.old + "# local override\n"
        self.site.write_text(custom)
        with self.assertRaises(SystemExit):
            routing.install(self.host)
        self.assertEqual(self.site.read_text(), custom)
        self.run.assert_not_called()
