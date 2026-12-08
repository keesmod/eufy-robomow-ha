"""Regression tests for local safety interlocks, entity availability and cloud client hygiene."""

from __future__ import annotations

import asyncio
from unittest.mock import MagicMock

import pytest
from homeassistant.exceptions import HomeAssistantError

from custom_components.eufy_robomow.cloud import EufyCloudClient, TuyaSessionError
from custom_components.eufy_robomow.const import (
    BACKEND_LOCAL,
    CONF_DEVICE_ID,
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


def test_generic_sensor_does_not_override_coordinator_entity_listener() -> None:
    assert "async_added_to_hass" not in EufyGenericSensor.__dict__
    assert "_handle_update" not in EufyGenericSensor.__dict__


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

    client.close()
    client._eufy_session.close.assert_called_once()
    client._tuya_session.close.assert_called_once()
