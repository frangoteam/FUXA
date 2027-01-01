# Reusable Modbus address maps

For Modbus TCP and RTU devices, open device properties and choose a CSV or
JSON address map. Save the device, then select an address symbol in the
Modbus tag editor to fill in the table, zero-based offset and type. The
normal manual fields remain available. Clearing the map does not change
existing tags. Importing or selecting a symbol does not read or write a PLC.

CSV uses this header and one row per symbol:

```csv
symbol,table,offset,type
D10,holding_register,10,Int16
X0.0,discrete_input,24576,Bool
```

The equivalent JSON is an array:

```json
[
  {"symbol":"D10","table":"holding_register","offset":10,"type":"Int16"},
  {"symbol":"X0.0","table":"discrete_input","offset":24576,"type":"Bool"}
]
```

These are illustrative mappings, not universal PLC addresses. Offsets are
zero-based protocol addresses within the selected table, not 4xxxx display
addresses. Supported tables are `coil`, `discrete_input`, `input_register`
and `holding_register`. Bit tables require `Bool`; register tables use the
existing Modbus tag types. Multi-register types must fit within the address
range. Symbols are unique within a map, ignoring case. Import rejects an
invalid file without replacing the previous map. Existing tags retain their
resolved addresses if the map is replaced.

Verify the mapping and byte order against the device documentation before
using it on equipment. A map is a configuration aid, not proof of a physical
device's addressing or permission to write.
