"""MRK-217: scripts/linux/offsite-secrets.sh – prepare/check never print a value and `ready` is honest (MRK-93)."""
import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "linux" / "offsite-secrets.sh"
KEY_ID = "key-id-canary-1234"
SECRET = "application-key-canary-5678"
PASSWORD = "repository-password-canary"

pytestmark = pytest.mark.skipif(os.name == "nt", reason="bash + POSIX permissions")


def run(directory, *args):
    env = {**os.environ, "OFFSITE_DIR": str(directory), "OFFSITE_EXPECT_UID": str(os.getuid())}
    return subprocess.run(["bash", str(SCRIPT), *args], env=env, capture_output=True, text=True, timeout=30)


def fill(directory, *, repository="s3:https://s3.eu-central-003.backblazeb2.com/bucket-canary/standa-hub", extra=""):
    (directory / "b2.env").write_text(f"RESTIC_REPOSITORY={repository}\nAWS_ACCESS_KEY_ID={KEY_ID}\n"
                                      f"AWS_SECRET_ACCESS_KEY={SECRET}\n{extra}", encoding="utf-8")
    (directory / "restic-password.txt").write_text(PASSWORD, encoding="utf-8")


def assert_no_values(result):
    out = result.stdout + result.stderr
    for canary in (KEY_ID, SECRET, PASSWORD, "bucket-canary", "backblazeb2"):
        assert canary not in out


def test_prepare_creates_private_templates_and_check_reports_not_ready(tmp_path):
    directory = tmp_path / "offsite"
    result = run(directory, "prepare")
    assert result.returncode == 0, result.stderr
    assert oct(directory.stat().st_mode & 0o777) == "0o700"
    for name in ("b2.env", "restic-password.txt"):
        assert oct((directory / name).stat().st_mode & 0o777) == "0o600"
    check = run(directory, "check")
    assert check.returncode == 1
    assert "repository_is_s3_https: False" in check.stdout and "ready: False" in check.stdout


def test_filled_secrets_are_ready_without_printing_values(tmp_path):
    directory = tmp_path / "offsite"
    assert run(directory, "prepare").returncode == 0
    fill(directory)
    check = run(directory, "check")
    assert check.returncode == 0, check.stdout
    assert check.stdout.strip().endswith("ready: True")
    assert "False" not in check.stdout
    assert_no_values(check)
    again = run(directory, "prepare")              # idempotent: never overwrites filled files
    assert "kept: b2.env" in again.stdout and (directory / "restic-password.txt").read_text() == PASSWORD


def test_generated_password_is_not_printed(tmp_path):
    directory = tmp_path / "offsite"
    result = run(directory, "prepare", "--generate-password")
    password = (directory / "restic-password.txt").read_text()
    assert len(password) >= 40 and password not in result.stdout + result.stderr


@pytest.mark.parametrize("breakage,flag", [
    ("loose_dir", "dir_mode_0700: False"),
    ("loose_file", "b2_env_mode_0600_root: False"),
    ("unknown_key", "only_known_keys: False"),
    ("local_repo", "repository_is_s3_https: False"),
    ("empty_password", "password_set: False"),
    ("symlink", "password_regular_file: False"),
])
def test_each_problem_makes_ready_false(tmp_path, breakage, flag):
    directory = tmp_path / "offsite"
    assert run(directory, "prepare").returncode == 0
    fill(directory, repository="/tmp/local-repo" if breakage == "local_repo" else
         "s3:https://s3.eu-central-003.backblazeb2.com/bucket-canary/standa-hub",
         extra="DATABASE_URL=postgresql://canary\n" if breakage == "unknown_key" else "")
    if breakage == "loose_dir":
        directory.chmod(0o755)
    elif breakage == "loose_file":
        (directory / "b2.env").chmod(0o644)
    elif breakage == "empty_password":
        (directory / "restic-password.txt").write_text("  \n", encoding="utf-8")
    elif breakage == "symlink":
        (directory / "restic-password.txt").unlink()
        (tmp_path / "elsewhere.txt").write_text(PASSWORD, encoding="utf-8")
        (directory / "restic-password.txt").symlink_to(tmp_path / "elsewhere.txt")
    check = run(directory, "check")
    assert check.returncode == 1 and flag in check.stdout and "ready: False" in check.stdout
    assert_no_values(check)


def test_requires_the_expected_owner_and_valid_arguments(tmp_path):
    env = {**os.environ, "OFFSITE_DIR": str(tmp_path / "x"), "OFFSITE_EXPECT_UID": str(os.getuid() + 1)}
    refused = subprocess.run(["bash", str(SCRIPT), "prepare"], env=env, capture_output=True, text=True, timeout=30)
    assert refused.returncode == 2 and "NOT_ROOT" in refused.stderr and not (tmp_path / "x").exists()
    assert run(tmp_path / "y", "prepare", "--oops").returncode == 2
    assert run(tmp_path / "y", "nonsense").returncode == 2


@pytest.mark.parametrize("key_id,secret,repository", [
    ('""', SECRET, None), (KEY_ID, '""', None), ("   ", SECRET, None), (KEY_ID, '""""', None),
    (KEY_ID, SECRET, '""'), (KEY_ID, SECRET, '"s3:http://x"'),
])
def test_empty_or_quoted_empty_values_are_not_ready_like_runtime(tmp_path, key_id, secret, repository):
    """Codex review #232: check must agree with offsite_restic.read_secrets, which strips spaces and quotes."""
    import offsite_restic
    directory = tmp_path / "offsite"
    assert run(directory, "prepare").returncode == 0
    repo = repository if repository is not None else '"s3:https://s3.eu-central-003.backblazeb2.com/bucket-canary/x"'
    (directory / "b2.env").write_text(f"RESTIC_REPOSITORY={repo}\nAWS_ACCESS_KEY_ID={key_id}\n"
                                      f"AWS_SECRET_ACCESS_KEY={secret}\n", encoding="utf-8")
    (directory / "restic-password.txt").write_text(PASSWORD, encoding="utf-8")
    check = run(directory, "check")
    assert check.returncode == 1 and "ready: False" in check.stdout
    assert_no_values(check)
    with pytest.raises(offsite_restic.OffsiteConfigError):
        offsite_restic.read_secrets(directory / "b2.env")


def test_quoted_values_and_last_line_win_like_runtime(tmp_path):
    import offsite_restic
    directory = tmp_path / "offsite"
    assert run(directory, "prepare").returncode == 0
    (directory / "b2.env").write_text(
        "AWS_ACCESS_KEY_ID=\nRESTIC_REPOSITORY = \"s3:https://s3.eu-central-003.backblazeb2.com/bucket-canary/x\"\n"
        f"AWS_ACCESS_KEY_ID=\"{KEY_ID}\"\r\nAWS_SECRET_ACCESS_KEY= {SECRET} \n", encoding="utf-8")
    (directory / "restic-password.txt").write_text(PASSWORD, encoding="utf-8")
    check = run(directory, "check")
    assert check.returncode == 0 and check.stdout.strip().endswith("ready: True"), check.stdout
    assert_no_values(check)
    assert offsite_restic.read_secrets(directory / "b2.env")["AWS_ACCESS_KEY_ID"] == KEY_ID
