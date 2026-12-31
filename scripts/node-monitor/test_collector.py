import json
import unittest
from unittest.mock import patch
import collector

ID = "00000000-0000-0000-0000-000000000001"
PC = dict(id=ID, online=True, os="windows", connected_at="session")


class Tests(unittest.TestCase):
    def test_allowlist(self):
        nodes = [PC, dict(PC, online=False), dict(PC, local=True),
                 dict(PC, os="linux"), dict(PC, id="../x")]
        self.assertEqual(collector.permitted(nodes, {ID: "windows", "../x": "windows"}), [PC])
        self.assertEqual(collector.permitted(nodes, {}), [])

    def test_fixed_probe(self):
        result = dict(exit_code=0, stdout=json.dumps({"total": 128, "cpu": 0}))
        with patch.object(collector, "hub", return_value=result) as send:
            node, record = collector.collect(dict(PC, command="forbidden"))
            self.assertEqual(node, ID)
            self.assertEqual(record["sample"]["cpu"], 0)
            self.assertEqual(record["connected"], "session")
            path, request = send.call_args.args
            self.assertEqual(path, "nodes/" + ID + "/exec")
            self.assertEqual(request["command"], (collector.BASE / "windows.ps1").read_text())
            self.assertEqual(request["timeout_secs"], 7)

    def test_errors(self):
        for result, reason in [({"timed_out": True}, "timeout"), ({"exit_code": 2}, "probe"),
                               ({"exit_code": 0, "stdout": "not JSON"}, "unavailable")]:
            with patch.object(collector, "hub", return_value=result):
                self.assertEqual(collector.collect(PC)[1]["error"], reason)


if __name__ == "__main__":
    unittest.main()
