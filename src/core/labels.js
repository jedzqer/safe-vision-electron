'use strict';

// NudeNet 18 类检测标签（model/320n.onnx）
const NUDENET_LABELS = [
  'FEMALE_GENITALIA_COVERED',
  'FACE_FEMALE',
  'BUTTOCKS_EXPOSED',
  'FEMALE_BREAST_EXPOSED',
  'FEMALE_GENITALIA_EXPOSED',
  'MALE_BREAST_EXPOSED',
  'ANUS_EXPOSED',
  'FEET_EXPOSED',
  'BELLY_COVERED',
  'FEET_COVERED',
  'ARMPITS_COVERED',
  'ARMPITS_EXPOSED',
  'FACE_MALE',
  'BELLY_EXPOSED',
  'MALE_GENITALIA_EXPOSED',
  'ANUS_COVERED',
  'FEMALE_BREAST_COVERED',
  'BUTTOCKS_COVERED',
];

const NUDENET_CATALOG = [
  { value: 'FEMALE_GENITALIA_COVERED', display: '女性生殖器（遮挡）' },
  { value: 'FACE_FEMALE', display: '女性面部' },
  { value: 'BUTTOCKS_EXPOSED', display: '臀部（裸露）' },
  { value: 'FEMALE_BREAST_EXPOSED', display: '女性胸部（裸露）' },
  { value: 'FEMALE_GENITALIA_EXPOSED', display: '女性生殖器（裸露）' },
  { value: 'MALE_BREAST_EXPOSED', display: '男性胸部（裸露）' },
  { value: 'ANUS_EXPOSED', display: '肛门（裸露）' },
  { value: 'FEET_EXPOSED', display: '脚部（裸露）' },
  { value: 'BELLY_COVERED', display: '腹部（遮挡）' },
  { value: 'FEET_COVERED', display: '脚部（遮挡）' },
  { value: 'ARMPITS_COVERED', display: '腋下（遮挡）' },
  { value: 'ARMPITS_EXPOSED', display: '腋下（裸露）' },
  { value: 'FACE_MALE', display: '男性面部' },
  { value: 'BELLY_EXPOSED', display: '腹部（裸露）' },
  { value: 'MALE_GENITALIA_EXPOSED', display: '男性生殖器（裸露）' },
  { value: 'ANUS_COVERED', display: '肛门（遮挡）' },
  { value: 'FEMALE_BREAST_COVERED', display: '女性胸部（遮挡）' },
  { value: 'BUTTOCKS_COVERED', display: '臀部（遮挡）' },
];

const NUDENET_DEFAULT_SELECTED = [
  'FACE_FEMALE',
  'FEMALE_GENITALIA_EXPOSED',
  'FEMALE_BREAST_EXPOSED',
];

// FASHN Human Parser 18 类分割标签（model/fashn_human_parser.onnx）
const FASHN_LABELS = [
  'background', 'face', 'hair', 'top', 'dress', 'skirt', 'pants', 'belt',
  'bag', 'hat', 'scarf', 'glasses', 'arms', 'hands', 'legs', 'feet',
  'torso', 'jewelry',
];

const FASHN_CATALOG = [
  { value: 'background', display: '背景' },
  { value: 'face', display: '面部' },
  { value: 'hair', display: '头发' },
  { value: 'top', display: '上衣' },
  { value: 'dress', display: '连衣裙' },
  { value: 'skirt', display: '裙子' },
  { value: 'pants', display: '裤子' },
  { value: 'belt', display: '腰带' },
  { value: 'bag', display: '包' },
  { value: 'hat', display: '帽子' },
  { value: 'scarf', display: '围巾' },
  { value: 'glasses', display: '眼镜' },
  { value: 'arms', display: '手臂' },
  { value: 'hands', display: '手' },
  { value: 'legs', display: '腿' },
  { value: 'feet', display: '脚' },
  { value: 'torso', display: '躯干' },
  { value: 'jewelry', display: '首饰' },
];

const FASHN_DEFAULT_SELECTED = ['face', 'torso', 'arms', 'hands', 'legs', 'feet'];

const MODEL_TYPES = {
  NudeNet: 'nudenet',
  FashnHumanParser: 'fashn',
};

function getDefaultValues(modelType) {
  if (modelType === MODEL_TYPES.FashnHumanParser) {
    return [...FASHN_DEFAULT_SELECTED];
  }
  return [...NUDENET_DEFAULT_SELECTED];
}

function isNudeNetLabel(value) {
  return NUDENET_LABELS.includes(value);
}

function isFashnLabel(value) {
  return FASHN_LABELS.includes(value);
}

function displayName(modelType, value) {
  const catalog = modelType === MODEL_TYPES.FashnHumanParser ? FASHN_CATALOG : NUDENET_CATALOG;
  const found = catalog.find((item) => item.value === value);
  return found ? found.display : value;
}

module.exports = {
  NUDENET_LABELS,
  NUDENET_CATALOG,
  NUDENET_DEFAULT_SELECTED,
  FASHN_LABELS,
  FASHN_CATALOG,
  FASHN_DEFAULT_SELECTED,
  MODEL_TYPES,
  getDefaultValues,
  isNudeNetLabel,
  isFashnLabel,
  displayName,
};
