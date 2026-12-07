import pytest

from service import explode


@pytest.fixture
def teardown_error(request):
    request.addfinalizer(lambda: explode("teardown evidence"))


@pytest.fixture
def setup_error():
    explode("setup evidence")


@pytest.mark.parametrize("value", ["x,y [z]::🧪"])
def test_failure_and_teardown(value, teardown_error):
    assert {"first": value, "second": [1, 2, 3]} == {
        "first": "expected first",
        "second": [4, 5, 6],
    }


def test_origin():
    explode("origin evidence")


def test_setup(setup_error):
    pass


@pytest.mark.xfail(reason="known failure")
def test_xfail():
    assert False


@pytest.mark.xfail(reason="unexpected pass")
def test_xpass():
    pass


@pytest.mark.xfail(strict=True, reason="strict unexpected pass")
def test_strict_xpass():
    pass


@pytest.mark.skip(reason="skip evidence")
def test_skip():
    pass
