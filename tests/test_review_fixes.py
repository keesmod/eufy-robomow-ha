"""Regression tests for local safety interlocks, entity availability and cloud client hygiene."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from homeassistant.exceptions import HomeAssistantError

from custom_components.eufy_robomow import async_unload_entry
from custom_components.eufy_robomow.cloud import EufyCloudClient, TuyaSessionError
from custom_components.eufy_robomow.config_flow import _discover_devices
from custom_components.eufy_robomow.const import (
    BACKEND_LOCAL,
    CONF_DEVICE_ID,
    DOMAIN,
    DP_CHILD_PROTECTION,
    DP_RAIN_DETECTION,
    OPERATING_MODE_CONTROL,
)
from custom_components.eufy_robomow.coordinator import EufyMowerCoordinator
from custom_components.eufy_robomow.select import EufyTravelSpeedSelect
from custom_components.eufy_robomow.sensor import EufyGenericSensor


def test_local_backend_refuses_rain_and_child_protection_writes() -> None:
    coordinator = object.__new__(EufyMowerCoordinator)
    coordinator.backend = BACKEND_LOCAL
    coordinator.operating_mode = OPERATING_MODE_CONTROL
    for dp in (DP_RAIN_DETECTION, DP_CHILD_PROTECTION):
        with pytest.raises(HomeAssistantError, match="read only"):
            asyncio.run(coordinator.async_send_command(dp, False))


def test_cloud_select_reflects_coordinator_availability() -> None:
    coordinator = MagicMock()
    coordinator.last_update_success = False
    coordinator.data = {"cloud_travel_speed": "normal"}
    entry = MagicMock()
    entry.data = {CONF_DEVICE_ID: "synthetic-device"}
    entity = EufyTravelSpeedSelect(coordinator, entry)
    assert entity.available is False
    coordinator.last_update_success = True
    assert entity.available is True
    assert entity.current_option == "normal"


def test_generic_sensor_publishes_once_per_coordinator_update() -> None:
    coordinator = MagicMock()
    coordinator.data = {"42": 10}
    entry = MagicMock()
    entry.data = {CONF_DEVICE_ID: "synthetic-device"}
    sensor = EufyGenericSensor(coordinator, entry, "42")

    with patch.object(sensor, "async_write_ha_state") as publish:
        asyncio.run(sensor.async_added_to_hass())
        coordinator.async_add_listener.assert_called_once()
        listener = coordinator.async_add_listener.call_args.args[0]
        coordinator.data = {"42": 20}
        listener()
        publish.assert_called_once_with()
        assert sensor.native_value == "20"


def test_cloud_client_closes_sessions_and_omits_raw_payloads() -> None:
    client = EufyCloudClient("user@example.invalid", "secret-pass", "dev-1")
    client._eufy_session = MagicMock()
    client._tuya_session = MagicMock()
    client._eufy_token = "tok"
    client._tuya_session_id = "sid"
    client._tuya_base_url = "https://a1.tuyaeu.com/api.json"
    client._tuya_username = "uid"

    fake_resp = MagicMock()
    fake_resp.json.return_value = {
        "success": False,
        "errorCode": "TOKEN_INVALID",
        "secretField": "SENSITIVE_TOKEN_DATA",
    }
    client._tuya_session.post.return_value = fake_resp
    with pytest.raises(TuyaSessionError) as exc_info:
        client._tuya_request("tuya.m.device.dp.get")
    assert "SENSITIVE_TOKEN_DATA" not in str(exc_info.value)

    fake_resp.json.return_value = {
        "success": False,
        "errorCode": "DEVICE_OFFLINE",
        "secretField": "SENSITIVE_DEVICE_DATA",
    }
    with pytest.raises(RuntimeError) as runtime_exc:
        client._tuya_request("tuya.m.device.dp.get")
    assert "SENSITIVE_DEVICE_DATA" not in str(runtime_exc.value)

    fake_login_resp = MagicMock()
    fake_login_resp.status_code = 401
    fake_login_resp.json.return_value = {"secretBlob": "SENSITIVE_LOGIN_DATA"}
    client._eufy_session.post.return_value = fake_login_resp
    with pytest.raises(ValueError) as login_exc:
        client._eufy_login()
    assert "SENSITIVE_LOGIN_DATA" not in str(login_exc.value)

    client.close()
    client._eufy_session.close.assert_called_once()
    client._tuya_session.close.assert_called_once()


def test_async_unload_entry_closes_cloud_client_in_executor() -> None:
    hass = MagicMock()
    hass.config_entries.async_unload_platforms = AsyncMock(return_value=True)
    executor_calls: list[object] = []

    async def fake_executor(func, *args):
        executor_calls.append(func)
        return func(*args)

    hass.async_add_executor_job = fake_executor
    entry = MagicMock()
    entry.entry_id = "entry-1"
    coordinator = MagicMock()
    coordinator.session_store = MagicMock()
    coordinator.session_store.async_save = AsyncMock()
    coordinator.cloud_client = MagicMock()
    hass.data = {DOMAIN: {"entry-1": coordinator}}

    result = asyncio.run(async_unload_entry(hass, entry))
    assert result is True
    assert executor_calls == [coordinator.cloud_client.close]
    coordinator.cloud_client.close.assert_called_once()
    assert "entry-1" not in hass.data[DOMAIN]


def test_discover_devices_closes_client_on_success_and_error() -> None:
    with patch("custom_components.eufy_robomow.cloud.EufyCloudClient") as cls:
        instance = MagicMock()
        instance.list_all_devices.return_value = [{"devId": "d1", "localKey": "k1"}]
        cls.return_value = instance
        assert _discover_devices("user@example.invalid", "pw") == [
            {"devId": "d1", "localKey": "k1"}
        ]
        instance.close.assert_called_once()

    with patch("custom_components.eufy_robomow.cloud.EufyCloudClient") as cls:
        instance = MagicMock()
        instance.list_all_devices.side_effect = ValueError("bad auth")
        cls.return_value = instance
        with pytest.raises(ValueError, match="bad auth"):
            _discover_devices("user@example.invalid", "pw")
        instance.close.assert_called_once()
