"""Release notes: which commits a tag covers, the fallback grouping, and when a model's answer is used."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("release_notes", SCRIPTS / "release_notes.py")
release_notes = importlib.util.module_from_spec(spec)
sys.modules["release_notes"] = release_notes
spec.loader.exec_module(release_notes)

MODEL = {"RELEASE_NOTES_BASE_URL": "https://models.example/v1/", "RELEASE_NOTES_API_KEY": "k", "RELEASE_NOTES_MODEL": "m"}


class Repository(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.cwd = os.getcwd()
        os.chdir(self.dir.name)
        # A repository of its own, away from the machine's git configuration (signing, hooks).
        env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        self.env = mock.patch.dict(os.environ, {**env, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
        self.env.start()
        self.git("init", "-q", "-b", "main")
        # Every v* tag counts as published unless a test says otherwise.
        self.released = mock.patch.object(release_notes, "released_tags", side_effect=self.tags)
        self.released.start()

    def tearDown(self):
        self.released.stop()
        self.env.stop()
        os.chdir(self.cwd)
        self.dir.cleanup()

    def git(self, *args):
        subprocess.run(["git", *args], check=True, capture_output=True)

    def tags(self):
        return set(subprocess.run(["git", "tag", "-l", "v*"], check=True, capture_output=True, text=True).stdout.split())

    def commit(self, message):
        self.git("commit", "-q", "--allow-empty", "-m", message)

    def test_a_tag_covers_the_commits_since_the_previous_release_tag(self):
        self.commit("初始提交")
        self.git("tag", "-a", "v0.1.1", "-m", "v0.1.1")
        self.commit("feat(core): 后台任务可以同时进行\n\n验证：全部测试通过")
        self.git("tag", "not-a-release")
        self.commit("fix(onebot): QQ 掉线后自动登回")
        self.git("tag", "-a", "v0.1.2", "-m", "v0.1.2")
        self.assertEqual(release_notes.previous_tag("v0.1.2"), "v0.1.1")
        self.assertIsNone(release_notes.previous_tag("v0.1.1"))
        self.assertEqual(
            release_notes.commits("v0.1.2", "v0.1.1"),
            [("feat(core): 后台任务可以同时进行", "验证：全部测试通过"), ("fix(onebot): QQ 掉线后自动登回", "")],
        )
        self.assertEqual(release_notes.commits("v0.1.1", None), [("初始提交", "")])

    def test_a_tag_whose_release_never_went_out_is_told_by_the_next_release(self):
        self.commit("初始提交")
        self.git("tag", "v0.1.1")
        self.commit("feat(desktop): Windows 客户端")
        self.git("tag", "v0.1.2")
        self.commit("fix(desktop): 托盘菜单能退出")
        self.git("tag", "v0.1.3")
        with mock.patch.object(release_notes, "released_tags", return_value={"v0.1.1", "v0.1.3"}):
            self.assertEqual(release_notes.previous_tag("v0.1.3"), "v0.1.1")
            self.assertEqual(release_notes.notes("v0.1.3", {}), "## 新功能\n- Windows 客户端\n\n## 修复\n- 托盘菜单能退出\n")

    def test_without_a_model_the_subjects_are_grouped_by_type_and_maintenance_is_left_out(self):
        self.commit("初始提交")
        self.git("tag", "v0.1.1")
        for message in (
            "fix(onebot): QQ 掉线后自动登回",
            "feat(core): 后台任务可以同时进行",
            "ci(release): 推标签自动发版",
            "refactor(memorizer): 记忆工具说明更短",
            "test: 放宽超时",
            "feat: 浏览器可以拖拽",
        ):
            self.commit(message)
        self.git("tag", "v0.1.2")
        with mock.patch.object(release_notes, "ask_model") as ask:
            text = release_notes.notes("v0.1.2", {})
        ask.assert_not_called()
        self.assertEqual(text, "## 新功能\n- 后台任务可以同时进行\n- 浏览器可以拖拽\n\n## 改进\n- 记忆工具说明更短\n\n## 修复\n- QQ 掉线后自动登回\n")

    def test_a_release_of_maintenance_alone_is_refused(self):
        self.commit("初始提交")
        self.git("tag", "v0.1.1")
        self.commit("ci(release): 推标签自动发版")
        self.git("tag", "v0.1.2")
        with self.assertRaises(SystemExit):
            release_notes.notes("v0.1.2", {})

    def test_the_model_rewrites_each_commit_and_a_failure_or_a_wrong_shape_falls_back(self):
        self.commit("初始提交")
        self.git("tag", "v0.1.1")
        self.commit("feat(core): 后台任务可以同时进行\n\n新任务立即开始。\n\n验证：全部通过")
        self.commit("ci(release): 推标签自动发版")
        self.commit("fix(onebot): QQ 掉线后自动登回")
        self.git("tag", "v0.1.2")
        written = '```json\n["后台任务最多 4 个同时进行。", "- QQ 掉线后会自己登回来。"]\n```'
        with mock.patch.object(release_notes, "ask_model", return_value=written) as ask:
            self.assertEqual(release_notes.notes("v0.1.2", MODEL), "## 新功能\n- 后台任务最多 4 个同时进行。\n\n## 修复\n- QQ 掉线后会自己登回来。\n\n<!-- notes:written -->\n")
        self.assertEqual(ask.call_args.args[:3], ("https://models.example/v1/", "k", "m"))
        self.assertEqual([subject for subject, _ in ask.call_args.args[3]], ["feat(core): 后台任务可以同时进行", "fix(onebot): QQ 掉线后自动登回"])
        fallback = "## 新功能\n- 后台任务可以同时进行\n\n## 修复\n- QQ 掉线后自动登回\n"
        with mock.patch.object(release_notes, "ask_model", side_effect=TimeoutError()):
            self.assertEqual(release_notes.notes("v0.1.2", MODEL), fallback)
        for answer in ('["只有一条"]', "## 新功能\n- 很多", '["", ""]', '[1, 2]'):
            with mock.patch.object(release_notes, "ask_model", return_value=answer):
                self.assertEqual(release_notes.notes("v0.1.2", MODEL), fallback, answer)

    def test_refuses_what_is_not_a_release_tag(self):
        with self.assertRaises(SystemExit):
            release_notes.notes("beta-20261130", {})


class Shape(unittest.TestCase):
    def test_the_model_sees_a_body_without_its_verification_record(self):
        self.assertEqual(release_notes.described("新任务立即开始。\n\n验证（在这个提交上单独跑）：\n- yarn lint 通过\n\n未做：部署"), "新任务立即开始。")
        self.assertEqual(release_notes.described("只有说明"), "只有说明")

    def test_the_request_numbers_the_commits_and_leaves_out_their_checks(self):
        captured = {}

        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def read(self, *args):
                return json.dumps({"choices": [{"message": {"content": "[]"}}]}).encode()

        def urlopen(request, timeout):
            captured.update(url=request.full_url, headers=dict(request.header_items()), body=json.loads(request.data))
            return Response()

        with mock.patch.object(release_notes.urllib.request, "urlopen", urlopen):
            release_notes.ask_model("https://models.example/v1/", "k", "m", [("feat: 甲", "说明\n\n验证：通过"), ("fix: 乙", "")])
        self.assertEqual(captured["url"], "https://models.example/v1/chat/completions")
        self.assertEqual(captured["headers"]["Authorization"], "Bearer k")
        self.assertEqual(captured["headers"]["User-agent"], "anonhub-release-notes")
        self.assertEqual(captured["body"]["model"], "m")
        self.assertEqual(captured["body"]["messages"][1]["content"], "1. feat: 甲\n说明\n\n2. fix: 乙")

if __name__ == "__main__":
    unittest.main()
