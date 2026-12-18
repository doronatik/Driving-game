// Game-wide constants.

// Start point: HaLeshem street (רחוב הלשם), Tel Mond, close to its southern end.
// The street runs almost exactly south -> north, so heading 0 faces up the street.
export const START = {
  lat: 32.24712,
  lng: 34.90696,
  heading: 0, // degrees, clockwise from north
  name: 'רחוב הלשם, תל מונד',
};

export const CAR = {
  wheelbase: 2.6, // m
  maxSteer: (33 * Math.PI) / 180, // front wheel angle at full lock
  maxLatAccel: 4.5, // m/s^2 - limits yaw rate at speed
  maxSpeed: 60 / 3.6, // m/s
  maxReverse: 12 / 3.6,
  accel: 2.8,
  brake: 7.5,
  drag: 0.45,
  wheelTurn: (135 * Math.PI) / 180, // on-screen steering wheel rotation at full lock
};

export const ROAD = {
  halfWidth: 2.3, // how far the car may drift sideways from the panorama track (m)
  junctionHalfWidth: 4.5,
  junctionRadius: 9,
  maxTurn: (82 * Math.PI) / 180, // widest turn accepted when picking the next road segment
};

export const VIEW = {
  camHeight: 2.5, // street-view camera height above the road (m)
  sideDist: 8, // assumed distance from the camera track to fences / house fronts (m)
  farDist: 90, // how far the street "corridor" extends along the road (m)
  wallHeight: 6.5, // height above the camera where street walls give way to sky (m)
  skyDist: 600,
  hfov: (84 * Math.PI) / 180,
  horizon: 0.36, // horizon line, as a fraction of screen height from the top
};

export const SETTINGS_KEY = 'tm-drive-settings-v1';
