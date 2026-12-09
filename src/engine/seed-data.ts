// Demo dataset: an automotive ECU board with a realistic ECN scenario.
// Used by the one-click seed generator so judges can evaluate SpecGuard
// with zero setup, and by the unit tests as a shared fixture.

import type { BomModel, ComponentChange } from './types.ts';

export const DEMO_BOM: BomModel = {
  components: [
    {
      id: 'u1-mcu',
      mpn: 'S32K144HFT0MLHT',
      name: 'Automotive MCU',
      category: 'mcu',
      attrs: {
        logicVoltage: 3.3,
        supplyRange: [2.7, 5.5],
        tempGrade: 'automotive',
        aecQ100: true,
        rohs: true,
        reach: true,
        lifecycle: 'active',
        packageCode: 'LQFP-64',
        busAddresses: [],
        interfaces: ['CAN', 'I2C', 'SPI', 'UART'],
      },
    },
    {
      id: 'u2-can',
      mpn: 'TJA1042T/3',
      name: 'High-speed CAN transceiver',
      category: 'transceiver',
      attrs: {
        logicVoltage: 3.3,
        supplyRange: [4.5, 5.5],
        tempGrade: 'automotive',
        aecQ100: true,
        rohs: true,
        reach: true,
        lifecycle: 'active',
        packageCode: 'SOIC-8',
        busAddresses: [],
        interfaces: ['CAN'],
      },
    },
    {
      id: 'u3-ldo',
      mpn: 'TPS7A1633QDGNRQ1',
      name: '3.3V LDO regulator',
      category: 'power',
      attrs: {
        logicVoltage: null,
        supplyRange: [3.0, 60],
        tempGrade: 'automotive',
        aecQ100: true,
        rohs: true,
        reach: true,
        lifecycle: 'active',
        packageCode: 'MSOP-8',
        busAddresses: [],
        interfaces: [],
      },
    },
    {
      id: 'u4-temp-sensor',
      mpn: 'TMP102AQDRLRQ1',
      name: 'I2C temperature sensor',
      category: 'sensor',
      attrs: {
        logicVoltage: 3.3,
        supplyRange: [1.4, 3.6],
        tempGrade: 'automotive',
        aecQ100: true,
        rohs: true,
        reach: true,
        lifecycle: 'active',
        packageCode: 'SOT-563',
        busAddresses: ['0x48'],
        interfaces: ['I2C'],
      },
    },
    {
      id: 'u5-eeprom',
      mpn: 'CAT24C256WI-GT3',
      name: '256Kb I2C EEPROM',
      category: 'memory',
      attrs: {
        logicVoltage: 3.3,
        supplyRange: [1.7, 5.5],
        tempGrade: 'industrial',
        aecQ100: false,
        rohs: true,
        reach: true,
        lifecycle: 'nrnd',
        packageCode: 'SOIC-8',
        busAddresses: ['0x50'],
        interfaces: ['I2C'],
      },
    },
    {
      id: 'r1-pullup',
      mpn: 'RC0805FR-074K7L',
      name: '4.7kΩ pull-up resistor',
      category: 'passive',
      attrs: {
        logicVoltage: null,
        supplyRange: null,
        tempGrade: 'industrial',
        aecQ100: false,
        rohs: true,
        reach: true,
        lifecycle: 'active',
        packageCode: '0805',
        busAddresses: [],
        interfaces: [],
      },
    },
  ],
  assemblies: [
    { id: 'asm-ecu-board', name: 'ECU main board Rev B', parentIds: ['asm-ecu-product'] },
    { id: 'asm-ecu-product', name: 'Vehicle ECU product', parentIds: [] },
  ],
  bomLines: [
    { assemblyId: 'asm-ecu-board', componentId: 'u1-mcu', refdes: 'U1', quantity: 1 },
    { assemblyId: 'asm-ecu-board', componentId: 'u2-can', refdes: 'U2', quantity: 1 },
    { assemblyId: 'asm-ecu-board', componentId: 'u3-ldo', refdes: 'U3', quantity: 1 },
    { assemblyId: 'asm-ecu-board', componentId: 'u4-temp-sensor', refdes: 'U4', quantity: 1 },
    { assemblyId: 'asm-ecu-board', componentId: 'u5-eeprom', refdes: 'U5', quantity: 1 },
    { assemblyId: 'asm-ecu-board', componentId: 'r1-pullup', refdes: 'R1,R2', quantity: 2 },
  ],
  nets: [
    { id: 'net-i2c', name: 'I2C_SDA/SCL', componentIds: ['u1-mcu', 'u4-temp-sensor', 'u5-eeprom'] },
    { id: 'net-can-txd', name: 'CAN_TXD', componentIds: ['u1-mcu', 'u2-can'] },
  ],
};

/**
 * The headline demo ECN: a shortage-driven CAN transceiver swap that drops
 * the logic rail to 1.8V and loses AEC-Q100 — exactly the class of change
 * that scraps a production run when firmware and compliance are not looped in.
 */
export const DEMO_CHANGE_CAN_SWAP: ComponentChange[] = [
  {
    componentId: 'u2-can',
    newMpn: 'SN65HVD230DR',
    newAttrs: {
      logicVoltage: 1.8,
      supplyRange: [3.0, 3.6],
      tempGrade: 'industrial',
      aecQ100: false,
      packageCode: 'SOIC-8',
    },
    reason: 'Original TJA1042 allocation shortage; broker offered SN65HVD230 as pin-compatible substitute.',
  },
];

/** A benign ECN: same-spec LDO second-source with full qualifications. */
export const DEMO_CHANGE_LDO_SECOND_SOURCE: ComponentChange[] = [
  {
    componentId: 'u3-ldo',
    newMpn: 'TLV76033QDBVRQ1',
    newAttrs: { packageCode: 'SOT-23-5' },
    reason: 'Qualify TI second source for the 3.3V rail; same electrical spec, different package.',
  },
];
