
require.config({
    waitSeconds: 200,
	paths: {

		"jquery": "../bower_components/jquery/dist/jquery",
		"lodash": "../bower_components/lodash/dist/lodash.min",
		"TweenMax": "../bower_components/greensock/src/uncompressed/TweenMax",
		"Klang": "klang"

	}

	// This will help with cache issues related to development.
	// urlArgs: "bust=" + Number(new Date())
});