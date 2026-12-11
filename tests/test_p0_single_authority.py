"""Offline transport/CLI regressions: the legacy V2 controller can never dispatch."""
import importlib.util
import pathlib
import unittest
from unittest.mock import Mock, patch

spec=importlib.util.spec_from_file_location('p0_recovery',pathlib.Path(__file__).parents[1]/'scripts/p0_digest_recovery.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class SingleAuthority(unittest.TestCase):
    def test_python_dispatch_disabled_even_with_environment_flag(self):
        with patch.dict(m.os.environ, {'P0_DISPATCH_AUTHORITY':'cloudflare'}):
            gh=m.GitHub('mock-only')
            gh.opener.open=Mock(side_effect=AssertionError('network forbidden'))
            with self.assertRaisesRegex(m.Unsafe,'PYTHON_DISPATCH_DISABLED'):
                gh.dispatch('2026-12-10','a'*32)
            gh.opener.open.assert_not_called()

    def test_transport_rejects_post_put_patch_delete(self):
        gh=m.GitHub('mock-only')
        gh.opener.open=Mock(side_effect=AssertionError('network forbidden'))
        for method in ['POST','PUT','PATCH','DELETE']:
            with self.assertRaisesRegex(m.Unsafe,'PYTHON_DISPATCH_DISABLED'):
                gh.request('/actions/workflows/437800152/dispatches',method,{})
        gh.opener.open.assert_not_called()

    def test_apply_cli_refuses_before_io(self):
        with patch.object(m.sys,'argv',['legacy','--apply','--state','/nonexistent/never-created']), patch.object(m,'load_state',side_effect=AssertionError('state accessed')), patch.object(m,'GitHub',side_effect=AssertionError('network client created')):
            with self.assertRaisesRegex(m.Unsafe,'PYTHON_DISPATCH_DISABLED'):m.main()

if __name__=='__main__':unittest.main()
