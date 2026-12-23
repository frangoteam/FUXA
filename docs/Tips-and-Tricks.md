Editor Keyboard Shortcuts:
- Ctrl + Left / Right: rotate selected item
- Ctrl + Shift + Left / Right: rotate the selected item in big step
- Shift + O / P: select the prev / next item
- Tab / Shift + Tab: select the prev / next item
- Ctrl + Up / Down: central zoom in / out
- Ctrl + Z / Y: undo / redo
- Shift + 'resize with mouse the selected item': lock width and height
- Shift + Up / Down / Left / Right: move the selected item
- Shift + SCROLLER: zoom by mouse position
- Ctrl + A: select all item
- Ctrl + G: group or ungroup selected item
- Ctrl + D: duplicate selected item
- Shift + 'Draw line': line gradient horizonal, vertical 45° diagonal
- Ctrl + X: cut selected item
- Ctrl + C / V: copy / paste selected item

## Test Modbus TCP devices without hardware (ProtoForge)

Building or testing HMI views usually needs a Modbus TCP slave that answers with realistic, changing values - before the real PLC or power meter is available. [ProtoForge](https://github.com/suoten/ProtoForge) (open source, MIT) simulates one in a single container, together with 30+ other industrial protocols (S7, OPC UA, IEC 104, GB28181, ...).

### 1. Start the simulated power meter

```bash
docker run -d --name protoforge -p 8000:8000 suoten/protoforge:latest
```

Open `http://localhost:8000`, log in, and create a device from the built-in `modbus_power_meter` template (Modbus TCP slave, port 5020, unit id 1), then start it. ProtoForge now serves holding registers whose values are continuously generated (three-phase voltages/currents, active/reactive power, power factor, energy).

If FUXA runs in Docker, put both containers on the same Docker network and use the container name as the host, e.g. `protoforge:5020`.

### 2. Connect FUXA to it

1. Install the `modbus-serial` plugin (FUXA prompts for it when a Modbus device is created).
2. In Editor > Devices, add a device:
   - Type: `ModbusTCP`
   - Address: `host:port` - for TCP the port is taken from the address string (e.g. `protoforge:5020`); the separate port field is not used
   - Polling: 1000 ms
3. Add tags from the template register map, e.g.:
   - `voltage_a`: type `Float32`, **address `1`**, memaddress `400000` (holding register 400001)
   - `active_power`: type `Float32`, address `13`, memaddress `400000`

Note that FUXA Modbus tag addresses are **1-based**: FUXA subtracts 1 internally, so address `1` reads wire register `0`. With 0-based addresses the computed offset becomes negative and reads fail.

Verified live with `frangoteam/fuxa:latest` (v1.3.7) polling `suoten/protoforge:latest`: device-values updated every cycle (`voltage_a` 218-222 V sine, `active_power` ~70 kW, `power_factor` 0.9).
